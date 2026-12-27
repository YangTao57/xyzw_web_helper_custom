import { openClubSession } from "./clubRequestPacer.js";
import { warGuessChannel, runWarGuessRewards } from "./warGuessRewards.js";
import { canCheer } from "./warGuessSchedule.js";
import { runHangUpAddTime, runHangUpLegacy, createHangUpTaskContext } from "./hangUpWorkflow.js";
import { runStudy } from "../../stores/events/study.ts";
import { dailyConnectionFailure } from "./dailyConnectionPolicy.js";
import { recordTaskResult, taskErrorResult } from "./taskResult.js";
import {
  LEGACY_HANGUP_UNLOCK_AFTER_LEVEL,
  getMainStageLevel,
} from "@/utils/gameFeatureUnlocks";

/**
 * 挂机、答题、签到类任务
 * 包含: claimHangUpRewards, batchAddHangUpTime, batchStudy, batchclubsign
 */

/**
 * 创建挂机、答题、签到类任务执行器
 * @param {Object} deps - 依赖项
 * @returns {Object} 任务函数集合
 */
export function createTasksHangUp(deps) {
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

  const report = (id, status, detail, warnings = []) => {
    recordTaskResult(tokenStatus, id, status, [detail], warnings);
    addLog({ time: new Date().toLocaleTimeString(), message: detail,
      type: ["failed", "partial"].includes(status) ? "error" : ["warning", "stopped"].includes(status) ? "warning" : "info" });
  };

  /**
   * 领取挂机奖励
   */
  const runHangUpBatch = async (includeRewards) => {
    const ids = [...new Set(selectedTokens.value)];
    if (!ids.length) return [];
    const context = deps.bottleTaskContext || createHangUpTaskContext();
    const outcomes = new Map();
    const finish = (id, status, detail, verificationDetails = []) => {
      const result = recordTaskResult(tokenStatus, id, status, [detail], [], {
        verificationRequired: verificationDetails.length > 0, verificationDetails,
      });
      outcomes.set(id, result);
      const name = tokens.value.find(token => token.id === id)?.name || id;
      addLog({ time: new Date().toLocaleTimeString(), message: `[挂机][${name}] ${detail}`,
        type: ["failed", "partial"].includes(status) ? "error" : ["warning", "stopped"].includes(status) ? "warning" : "info" });
    };
    isRunning.value = true;
    shouldStop.value = false;
    ids.forEach(id => { tokenStatus.value[id] = "waiting"; });
    try {
      await Promise.all(ids.map(async tokenId => {
        if (shouldStop.value) return finish(tokenId, "stopped", "手动停止");
        if (!tokens.value.some(t => t.id === tokenId)) return finish(tokenId, "unavailable", "账号已移除");
        tokenStatus.value[tokenId] = "running";
        const steps = [];
        const options = { context, tokenId, stopped: () => shouldStop.value,
          isDisconnected: () => ["disconnected", "closed", "error"].includes(tokenStore.getWebSocketStatus?.(tokenId)),
          send: (cmd, params, timeout) => tokenStore.sendMessageWithPromise(tokenId, cmd, params, timeout),
          spacingMs: deps.delayConfig?.command ?? batchSettings.commandDelay,
        };
        const add = result => { steps.push(result); return result; };
        const conclude = () => {
          const details = steps.map(step => step.detail);
          const pending = steps.filter(step => step.verificationRequired).flatMap(step => step.verificationDetails?.length ? step.verificationDetails : [step.detail]);
          const errors = steps.some(step => ["failed", "partial"].includes(step.status));
          const confirmed = steps.some(step => step.status === "completed" || step.confirmed > 0);
          const status = shouldStop.value ? "stopped" : errors ? (confirmed ? "partial" : "failed")
            : pending.length || steps.some(step => step.status === "warning") ? "warning"
            : steps.every(step => step.status === "skipped") ? "skipped" : "completed";
          finish(tokenId, status, `${shouldStop.value ? "手动停止；" : ""}${details.join("；")}`, pending);
        };
        try {
          await ensureConnection(tokenId);
          if (shouldStop.value) throw Object.assign(new Error("手动停止"), { stopped: true });
          if (includeRewards) {
            try {
              await options.send("system_claimhangupreward", {}, 5000);
              add({ status: "completed", confirmed: 1, detail: "挂机领奖：本入口已确认 1 次（不含加钟）" });
            } catch (error) {
              if (error?.stopped || shouldStop.value) throw error;
              const halt = dailyConnectionFailure(error, tokenStore, tokenId);
              const result = taskErrorResult(error);
              add({ ...result, status: halt ? "warning" : result.status,
                detail: `挂机领奖：${halt ? "结果待核验；连接或请求中断；" : ""}${result.detail}`,
                verificationRequired: halt || result.status === "warning" });
              if (halt) { steps.push({ status: "warning", verificationRequired: true, detail: "结果待核验：后续加钟及功法残卷未执行，未重发领奖" }); conclude(); return; }
            }
          }
          const clock = add(await runHangUpAddTime(options));
          if (clock.haltDaily) {
            if (includeRewards) add({ status: "warning", verificationRequired: true, detail: "结果待核验：连接中断，后续功法残卷未执行" });
            conclude(); return;
          }
          if (includeRewards && !shouldStop.value) {
            try {
              const level = getMainStageLevel(await tokenStore.sendGetRoleInfo(tokenId));
              if (level === null) add({ status: "warning", verificationRequired: true, detail: "功法残卷待核验：缺少主线关卡，未发送领取请求" });
              else if (level > LEGACY_HANGUP_UNLOCK_AFTER_LEVEL) add(await runHangUpLegacy(options));
              else add({ status: "skipped", detail: `功法残卷：主线 ${level} 未超过 ${LEGACY_HANGUP_UNLOCK_AFTER_LEVEL}，正常跳过` });
            } catch (error) {
              if (error?.stopped || shouldStop.value) throw error;
              add({ status: "warning", verificationRequired: true, detail: `功法残卷待核验：状态查询失败（${error?.message || "未知原因"}），未发送领取` });
            }
          }
          conclude();
        } catch (error) {
          const result = taskErrorResult(error, steps.some(step => step.confirmed > 0));
          const pending = dailyConnectionFailure(error, tokenStore, tokenId) || result.status === "warning";
          const detail = `${steps.map(step => step.detail).join("；")}${steps.length ? "；" : ""}${pending ? "结果待核验：" : ""}${result.detail}`;
          finish(tokenId, shouldStop.value || error?.stopped ? "stopped" : pending ? "warning" : result.status, detail, pending ? [detail] : []);
        } finally {
          try {
            const close = tokenStore.closeWebSocketConnectionAsync || tokenStore.closeWebSocketConnection;
            await close.call(tokenStore, tokenId);
          } finally { releaseConnectionSlot(tokenId); }
        }
      }));
    } finally {
      isRunning.value = false;
      currentRunningTokenId.value = null;
    }
    return ids.map(id => outcomes.get(id));
  };
  const claimHangUpRewards = () => runHangUpBatch(true);

  /**
   * 一键加钟
   */
  const batchAddHangUpTime = () => runHangUpBatch(false);

  /**
   * 一键答题
   */
  const batchStudy = async () => {
    const ids = [...new Set(selectedTokens.value)];
    if (!ids.length) return;
    isRunning.value = true;
    shouldStop.value = false;
    ids.forEach(id => { tokenStatus.value[id] = "waiting"; });
    try {
      await Promise.all(ids.map(async tokenId => {
        if (shouldStop.value) return report(tokenId, "stopped", "手动停止");
        const token = tokens.value.find(item => item.id === tokenId);
        if (!token) return report(tokenId, "unavailable", "账号已移除");
        tokenStatus.value[tokenId] = "running";
        const label = `[一键答题][${token.name || "当前账号"}]`;
        try {
          const result = await runStudy(tokenStore, tokenId, {
            open: () => ensureConnection(tokenId),
            close: async () => {
              try { await tokenStore.closeWebSocketConnection(tokenId); }
              finally { releaseConnectionSlot(tokenId); }
            },
            stopped: () => shouldStop.value,
            log: detail => addLog({ time: new Date().toLocaleTimeString(), message: `${label} ${detail}`, type: "info" }),
          });
          report(tokenId, result.status, `${label} ${result.detail}`, result.warnings);
        } catch (error) {
          const result = taskErrorResult(error);
          report(tokenId, result.status, `${label} ${result.detail}`);
        }
      }));
    } finally {
      isRunning.value = false;
      currentRunningTokenId.value = null;
    }
  };

  /**
   * 一键俱乐部签到
   */
  const batchclubsign = async () => {
    if (selectedTokens.value.length === 0) return;
    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;
      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始一键俱乐部签到: ${token.name} ===`,
          type: "info",
        });
        await ensureConnection(tokenId);
        if (shouldStop.value) return;
        await tokenStore.sendMessageWithPromise(
          tokenId,
          "legion_signin",
          {},
          5000,
        );
        await new Promise((r) => setTimeout(r, 500));
        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== ${token.name} 俱乐部签到已完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 俱乐部签到失败: ${error.message || "未知错误"}`,
          type: "error",
        });
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot(tokenId);
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);
    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量俱乐部签到结束");
  };

  // 两个入口共用逐号发放与兑换流程。单独补领不依赖赛程、排行榜，也不会使用拍手器。
  const batchWarGuessCheer = (legionId, guessCoin, closesAt) =>
    runWarBatch({ legionId, guessCoin, closesAt });
  const batchWarGuessRewards = () => runWarBatch(null);

  async function runWarBatch(plan) {
    const ids = [...new Set(selectedTokens.value)];
    const { legionId, guessCoin, closesAt } = plan || {};
    if (isRunning.value || deps.warGuessDisposed?.()) return;
    if (!ids.length) return message.warning("请先选择账号");
    if (plan && !canCheer(closesAt)) return message.warning("月赛助威赛程未确认或已截止，未执行");
    if (plan && (!legionId || !Number.isInteger(guessCoin) || guessCoin < 1 || guessCoin > 20))
      return message.warning("请选择俱乐部并输入 1 至 20 个拍手器");
    isRunning.value = true;
    shouldStop.value = false;
    const stopped = () => shouldStop.value || !!deps.warGuessDisposed?.();
    const open = () => !stopped() && canCheer(closesAt);
    const outcomes = [];
    const roles = new Set();
    ids.forEach(id => { tokenStatus.value[id] = "waiting"; });

    async function runOne(id) {
      const token = tokens.value.find(t => t.id === id);
      const log = (text, type = "info") => addLog({ time: new Date().toLocaleTimeString(), type,
        message: "[月赛助威][" + (token?.name || "已移除账号") + "] " + text });
      const finish = (status, text) => {
        tokenStatus.value[id] = status;
        outcomes.push(status);
        log(text, status === "failed" ? "error" : status === "warning" ? "warning" : status === "completed" ? "success" : "info");
      };
      const stopIfClosed = () => {
        if (!stopped() && (!plan || open())) return false;
        finish("skipped", stopped() ? "已停止，跳过后续操作" : "已截止，未发送助威");
        return true;
      };
      if (!token) return finish("skipped", "账号已移除");
      if (stopIfClosed()) return;
      const target = { id, token: token.token, roleId: token.roleId };
      let channel, connected = false, attempted = false, cheer = "";
      tokenStatus.value[id] = "running";
      try {
        await openClubSession(deps, target, () => stopped() || !!plan && !open(),
          deps.openWarConnection ?? (key => ensureConnection(key)));
        connected = true;
        if (stopIfClosed()) return;
        channel = warGuessChannel(deps, target, stopped);
        const { send } = channel;
        if (plan) {
          // 保留原有的拍手器领取、榜单核对和 20 次上限。
          try { await send("warguess_getguesscoinreward", {}, 3000, open); }
          catch (error) {
            if (error?.code === 400340) return finish("warning", "领取拍手器待核验（400340，warguess_getguesscoinreward），未继续");
            // 已有拍手器仍可使用，但必须重新核对榜单。
          }
          if (stopIfClosed()) return;
          const rank = await send("warguess_getrank", { bfId: "" }, 5000, open);
          if (stopIfClosed()) return;
          const rows = rank?.list && typeof rank.list === "object" ? Object.values(rank.list) : [];
          if (!rows.length || rows.some(row => !row || typeof row !== "object" ||
              (row.guessNum !== undefined && (!Number.isInteger(row.guessNum) || row.guessNum < 0)))) {
            return finish("skipped", "无法核对助威次数，未提交");
          }
          const total = rows.reduce((sum, row) => sum + (row.guessNum ?? 0), 0);
          if (total > 20) return finish("warning", "已助威次数异常，未执行");
          if (total === 20) {
            cheer = "助威已满 20 次";
          } else {
            const use = Math.min(guessCoin, 20 - total);
            if (stopIfClosed()) return;
            attempted = true;
            const data = await send("warguess_startguess", { guessCoin: use, legionId }, 5000, open);
            const reply = data?.guessLegion;
            if (!Number.isInteger(reply?.guessNum) || reply.guessNum < use || reply.guessNum > 20 ||
              (reply.id && String(reply.id) !== String(legionId))) {
              return finish("warning", "助威回执待核验，未领邮件或兑换");
            }
            cheer = "本次助威 " + use + " 次";
          }
        }
        if (stopped()) return finish("stopped", (cheer ? cheer + "，" : "") + "已停止，未继续领兑");
        const outcome = await runWarGuessRewards({
          send, stopped, expectedRole: target.roleId, afterCheer: attempted, claimedRoles: roles,
          ...deps.warGuessRuntime,
        });
        const status = cheer && outcome.status === "skipped" ? "completed" : outcome.status;
        finish(status, [cheer, outcome.detail].filter(Boolean).join("，"));
      } catch (error) {
        const code = Number.isSafeInteger(error?.code) ? "（" + error.code + "）" : "";
        if (error?.warGuessNotSent && stopIfClosed()) return;
        if (attempted && !error?.warGuessNotSent) finish("warning", "助威结果待核验" + code + "，未重试或兑换");
        else if (stopped()) finish("stopped", "已停止");
        else if (error?.code === 400000) finish("skipped", "功能未解锁或道具不可用" + code);
        else finish("failed", "连接或读取失败" + code + "，未执行后续操作");
      } finally {
        if (connected) {
          try {
            if (!channel?.client || tokenStore.getWebSocketClient(id) === channel.client) {
              const close = tokenStore.closeWebSocketConnectionAsync || tokenStore.closeWebSocketConnection;
              await close.call(tokenStore, id);
            }
          } catch { log("关闭连接失败，请核对连接状态", "warning"); }
          finally { releaseConnectionSlot(id); }
        }
      }
    }
    try {
      for (const id of ids) await runOne(id);
    } finally {
      isRunning.value = false;
      currentRunningTokenId.value = null;
    }
    const count = state => outcomes.filter(s => s === state).length;
    const summary = (plan ? "月赛助威" : "月赛补领") + "结束，完成 " + count("completed") +
      "，跳过 " + count("skipped") + "，待核验 " + count("warning") + "，失败 " + count("failed") + "，停止 " + count("stopped");
    if (count("failed") || count("warning") || stopped()) message.warning(summary);
    else message.success(summary);
  }

  return {
    claimHangUpRewards,
    batchAddHangUpTime,
    batchStudy,
    batchclubsign,
    batchWarGuessCheer,
    batchWarGuessRewards,
  };
}

