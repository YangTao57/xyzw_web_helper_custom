/**
 * 逐鹿盐山竞猜任务 V2
 * - 先补领所有历史期次中“正确且尚未领取”的竞猜奖励
 * - 当前赛程 ID 必须明确提供；没有可靠的通用自动发现协议时绝不回退到旧期次
 * - 按 apex_getguesslist.cheerCnt 计算支持占比，选择支持人数更多的一方
 * - 竞猜和领奖均通过 apex_getroleinfo 回读确认，不因超时盲目重发
 */

const DEFAULT_DELAY_MS = 500;
const PAGE_SIZE = 5;
const MAX_GUESS_PAGES = 64;

export function normalizeApexScheduleId(value) {
  if (value === null || value === undefined || value === "") return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * guessClaimMap 语义已由 2026-11-03 三个真实 BIN 验证：
 * - teamId: false：正确竞猜，奖励尚未领取
 * - teamId: true：奖励已领取
 * - _teamId: false：失败竞猜，不存在可领取奖励
 */
export function getApexPendingClaims(guessClaimMap = {}) {
  if (!guessClaimMap || typeof guessClaimMap !== "object") return [];
  const claims = [];
  for (const [scheduleKey, teamMap] of Object.entries(guessClaimMap)) {
    const scheduleId = normalizeApexScheduleId(scheduleKey);
    if (!scheduleId || !teamMap || typeof teamMap !== "object" || Array.isArray(teamMap)) continue;
    for (const [teamId, claimed] of Object.entries(teamMap)) {
      if (!teamId || teamId.startsWith("_") || claimed !== false) continue;
      claims.push({ scheduleId, teamId });
    }
  }
  return claims.sort((a, b) => a.scheduleId - b.scheduleId || a.teamId.localeCompare(b.teamId));
}

/** cheerCnt 是竞猜列表中的支持计数；voteCnt 属于对阵图，不能互相替代。 */
export function chooseApexMajority(team0, team1) {
  if (!team0?.teamId || !team1?.teamId || team0.teamId === team1.teamId) return null;
  if (team0.cheerCnt === null || team0.cheerCnt === undefined ||
      team1.cheerCnt === null || team1.cheerCnt === undefined) return null;
  const count0 = Number(team0.cheerCnt);
  const count1 = Number(team1.cheerCnt);
  if (!Number.isFinite(count0) || !Number.isFinite(count1) || count0 < 0 || count1 < 0) return null;
  const total = count0 + count1;
  if (total <= 0 || count0 === count1) return null;
  const team = count0 > count1 ? team0 : team1;
  const count = count0 > count1 ? count0 : count1;
  return { team, count, total, share: (count / total) * 100 };
}

export function isApexGroupAlreadyGuessed(group, guessedTeamIds) {
  if (!Array.isArray(group) || !(guessedTeamIds instanceof Set)) return false;
  return group.some(team => team?.teamId && guessedTeamIds.has(String(team.teamId)));
}

function readGuessedTeamIds(apexInfo, scheduleId) {
  const list = apexInfo?.guessMap?.[String(scheduleId)];
  return new Set(Array.isArray(list) ? list.map(String) : []);
}

function readClaimState(apexInfo, scheduleId, teamId) {
  return apexInfo?.guessClaimMap?.[String(scheduleId)]?.[teamId];
}

export function createTasksApex(deps) {
  const {
    selectedTokens,
    tokens,
    tokenStatus,
    isRunning,
    shouldStop,
    ensureConnection,
    releaseConnectionSlot,
    connectionQueue,
    batchSettings,
    tokenStore,
    addLog,
    message,
    currentRunningTokenId,
  } = deps;
  const wait = typeof deps.wait === "function"
    ? deps.wait
    : ms => new Promise(resolve => setTimeout(resolve, ms));

  const log = (text, type = "info") => addLog({
    time: new Date().toLocaleTimeString(),
    message: text,
    type,
  });

  const fetchApexInfo = async tokenId => {
    const response = await tokenStore.sendMessageWithPromise(tokenId, "apex_getroleinfo", {}, 8000);
    if (!response || !response.apexRoleInfo || typeof response.apexRoleInfo !== "object") {
      throw new Error("apex_getroleinfo 未返回有效 apexRoleInfo");
    }
    return response.apexRoleInfo;
  };

  const batchApexGuess = async (configuredScheduleId = null) => {
    const selectedIds = [...new Set(selectedTokens.value || [])];
    if (!selectedIds.length) return;

    const scheduleId = normalizeApexScheduleId(configuredScheduleId);
    isRunning.value = true;
    shouldStop.value = false;
    selectedIds.forEach(id => { tokenStatus.value[id] = "waiting"; });

    try {
      const taskPromises = selectedIds.map(async tokenId => {
        if (shouldStop.value) {
          tokenStatus.value[tokenId] = "stopped";
          return;
        }

        tokenStatus.value[tokenId] = "running";
        const token = (tokens.value || []).find(item => item.id === tokenId);
        const tokenName = token?.name || String(tokenId);

        try {
          await ensureConnection(tokenId);
          log(`=== 开始逐鹿盐山处理: ${tokenName} ===`);

          let apexInfo = await fetchApexInfo(tokenId);
          const initialPendingClaims = getApexPendingClaims(apexInfo.guessClaimMap);
          let claimSuccess = 0;
          let claimUnconfirmed = 0;
          let claimReadbackFailed = false;

          // 阶段一：先处理全部历史奖励。每次请求后独立回读，不重发结果未知的请求。
          for (const claim of initialPendingClaims) {
            if (shouldStop.value) break;
            if (readClaimState(apexInfo, claim.scheduleId, claim.teamId) !== false) continue;

            let claimError = null;
            try {
              await tokenStore.sendMessageWithPromise(
                tokenId,
                "apex_guessclaim",
                { scheduleId: claim.scheduleId, teamId: claim.teamId },
                8000,
              );
            } catch (error) {
              claimError = error;
            }

            await wait(250);
            try {
              apexInfo = await fetchApexInfo(tokenId);
            } catch (readError) {
              claimUnconfirmed++;
              claimReadbackFailed = true;
              log(`${tokenName} 领奖结果待核验 ${claim.scheduleId}/${claim.teamId}：回读失败；不自动重发（${readError.message}）`, "warning");
              // 无法读取服务端状态时，不继续发送后续领奖/竞猜请求。
              break;
            }

            const confirmed = readClaimState(apexInfo, claim.scheduleId, claim.teamId) === true;
            if (confirmed) {
              claimSuccess++;
              log(`${tokenName} 已确认领取历史奖励 ${claim.scheduleId}/${claim.teamId}${claimError ? "（请求异常后由状态回读确认）" : ""} ✓`, "success");
            } else {
              claimUnconfirmed++;
              log(`${tokenName} 领奖未确认 ${claim.scheduleId}/${claim.teamId}：${claimError?.message || "服务器状态仍未变为 true"}；本轮不重发`, "warning");
            }
            await wait(DEFAULT_DELAY_MS);
          }

          if (shouldStop.value) {
            tokenStatus.value[tokenId] = "stopped";
            log(`${tokenName} 已停止；已确认领奖 ${claimSuccess}，待核验 ${claimUnconfirmed}`, "warning");
            return;
          }
          if (claimReadbackFailed) {
            tokenStatus.value[tokenId] = "completed";
            log(`${tokenName} 领奖状态无法回读；为避免在未知状态下继续操作，本轮不提交新竞猜`, "warning");
            return;
          }

          const pendingAfterClaims = getApexPendingClaims(apexInfo.guessClaimMap).length;
          if (!scheduleId) {
            log(`${tokenName} 未填写经当期请求核实的赛程 ID：历史奖励处理完毕，剩余可领 ${pendingAfterClaims}；本轮不提交新竞猜`, "warning");
            tokenStatus.value[tokenId] = "completed";
            return;
          }

          // 阶段二：读取明确指定的当前赛程。没有自动发现依据时不猜测、不回退到 46。
          let allGroups = [];
          let idx = 0;
          let pageCount = 0;
          let reachedEnd = false;
          while (pageCount < MAX_GUESS_PAGES) {
            if (shouldStop.value) break;
            const response = await tokenStore.sendMessageWithPromise(
              tokenId,
              "apex_getguesslist",
              { scheduleId, idx },
              8000,
            );
            const groups = Array.isArray(response?.apexGuessList) ? response.apexGuessList : [];
            allGroups.push(...groups);
            pageCount++;
            if (response?.last === true || groups.length === 0) {
              reachedEnd = true;
              break;
            }
            idx += PAGE_SIZE;
            await wait(150);
          }

          if (shouldStop.value) {
            tokenStatus.value[tokenId] = "stopped";
            log(`${tokenName} 已停止；本轮未继续提交竞猜`, "warning");
            return;
          }
          if (!reachedEnd) {
            log(`${tokenName} 竞猜列表超过 ${MAX_GUESS_PAGES} 页且未收到 last=true/空页；为避免不完整赛程下竞猜，本轮停止提交`, "warning");
            tokenStatus.value[tokenId] = "completed";
            return;
          }
          if (!allGroups.length) {
            log(`${tokenName} 赛程 ${scheduleId} 没有返回对阵；未提交竞猜`, "warning");
            tokenStatus.value[tokenId] = "completed";
            return;
          }

          let guessedTeamIds = readGuessedTeamIds(apexInfo, scheduleId);
          let guessSuccess = 0;
          let guessSkipped = 0;
          let guessFailed = 0;
          let guessUnconfirmed = 0;

          // 阶段三：任一方已竞猜即跳过整场；只比较 cheerCnt，不使用 voteCnt。
          for (const group of allGroups) {
            if (shouldStop.value) break;
            if (!Array.isArray(group) || group.length < 2 || !group[0] || !group[1]) {
              guessSkipped++;
              log(`${tokenName} 赛程 ${scheduleId} 存在不完整对阵，跳过`, "warning");
              continue;
            }

            const [team0, team1] = group;
            if (isApexGroupAlreadyGuessed([team0, team1], guessedTeamIds)) {
              guessSkipped++;
              continue;
            }

            const decision = chooseApexMajority(team0, team1);
            if (!decision) {
              guessSkipped++;
              log(`${tokenName} ${team0.name || team0.teamId} / ${team1.name || team1.teamId} 的 cheerCnt 缺失、异常或相同，跳过竞猜`, "warning");
              continue;
            }

            let guessError = null;
            let guessResponse = null;
            try {
              guessResponse = await tokenStore.sendMessageWithPromise(
                tokenId,
                "apex_guess",
                { teamId: decision.team.teamId },
                8000,
              );
            } catch (error) {
              guessError = error;
            }

            await wait(250);
            try {
              apexInfo = await fetchApexInfo(tokenId);
            } catch (readError) {
              guessUnconfirmed++;
              log(`${tokenName} 竞猜 ${decision.team.name || decision.team.teamId} 结果待核验：回读失败，不自动重发（${readError.message}）`, "warning");
              // 状态未知时停止本账号后续竞猜，避免重复/错序操作。
              break;
            }

            guessedTeamIds = readGuessedTeamIds(apexInfo, scheduleId);
            if (guessedTeamIds.has(String(decision.team.teamId))) {
              guessSuccess++;
              const percent = `${decision.share.toFixed(2)}%`;
              const serverCount = Number.isFinite(Number(guessResponse?.newGuessCnt))
                ? `，服务器计数 ${guessResponse.newGuessCnt}`
                : "";
              log(`${tokenName} 已确认竞猜 ${decision.team.name || decision.team.teamId}，支持占比 ${percent}（cheerCnt ${decision.count}/${decision.total}${serverCount}）✓`, "success");
            } else if (isApexGroupAlreadyGuessed([team0, team1], guessedTeamIds)) {
              guessSkipped++;
              log(`${tokenName} ${team0.name || team0.teamId} / ${team1.name || team1.teamId} 已由其他请求完成竞猜，跳过`, "warning");
            } else if (guessError) {
              guessFailed++;
              log(`${tokenName} 竞猜 ${decision.team.name || decision.team.teamId} 失败且回读未确认：${guessError.message}；不自动重发`, "error");
            } else {
              guessUnconfirmed++;
              log(`${tokenName} 竞猜 ${decision.team.name || decision.team.teamId} 请求已返回，但 guessMap 未确认；不自动重发`, "warning");
            }
            await wait(DEFAULT_DELAY_MS);
          }

          const finalPendingClaims = getApexPendingClaims(apexInfo.guessClaimMap).length;
          tokenStatus.value[tokenId] = "completed";
          log(`=== ${tokenName} 逐鹿盐山结束：领奖确认 ${claimSuccess}、领奖待核验 ${claimUnconfirmed}、剩余可领 ${finalPendingClaims}；竞猜确认 ${guessSuccess}、跳过 ${guessSkipped}、失败 ${guessFailed}、待核验 ${guessUnconfirmed} ===`,
            claimUnconfirmed || guessFailed || guessUnconfirmed || finalPendingClaims ? "warning" : "success");
        } catch (error) {
          tokenStatus.value[tokenId] = "failed";
          log(`${tokenName} 逐鹿盐山处理失败：${error.message}`, "error");
        } finally {
          try {
            tokenStore.closeWebSocketConnection(tokenId);
          } finally {
            releaseConnectionSlot(tokenId);
          }
          log(`${tokenName} 连接已关闭（队列: ${connectionQueue?.active ?? 0}/${batchSettings?.maxActive ?? 0}）`);
        }
      });

      await Promise.all(taskPromises);
    } finally {
      isRunning.value = false;
      currentRunningTokenId.value = null;
    }

    message?.success?.("批量逐鹿盐山竞猜/补领奖结束");
  };

  return { batchApexGuess };
}
