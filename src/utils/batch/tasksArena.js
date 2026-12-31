/**
 * 竞技场、补齐类任务
 * 包含: batcharenafight, batchTopUpFish, batchTopUpArena
 */

import { runMonthlyTopUp } from "./monthlyTopUp.js";

/**
 * 创建竞技场、补齐类任务执行器
 * @param {Object} deps - 依赖项
 * @returns {Object} 任务函数集合
 */
export function createTasksArena(deps) {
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
    currentSettings,
    pickArenaTargetId,
    delayConfig,
    loadSettings,
  } = deps;

  /**
   * 一键竞技场战斗3次
   */
  const batcharenafight = async () => {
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
      // 加载该Token的独立配置，如果未找到则回退到currentSettings(虽然可能不准确，但作为最后的兜底)
      const tokenSettings = loadSettings ? (loadSettings(tokenId) || currentSettings) : currentSettings;
      
      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始一键竞技场战斗: ${token.name} ===`,
          type: "info",
        });
        await ensureConnection(tokenId);
        if (shouldStop.value) return;

        // 检查咸神门票 (ID: 1007)
        let role = tokenStore.gameData?.roleInfo?.role;
        if (!role) {
          try {
            const roleInfo = await tokenStore.sendGetRoleInfo(tokenId);
            role = roleInfo?.role;
          } catch {}
        }
        const ticketCount = role?.items?.[1007]?.quantity || 0;
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 当前咸神门票: ${ticketCount}`,
          type: "info",
        });

        if (ticketCount <= 0) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 咸神门票不足，无法进行竞技场战斗`,
            type: "warning",
          });
          tokenStatus.value[tokenId] = "completed";
          return;
        }

        const teamInfo = await tokenStore.sendMessageWithPromise(
          tokenId,
          "presetteam_getinfo",
          {},
          5000,
        );
        if (!teamInfo || !teamInfo.presetTeamInfo) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `阵容信息异常: ${JSON.stringify(teamInfo)}`,
            type: "warning",
          });
        }

        const currentFormation = teamInfo?.presetTeamInfo?.useTeamId;
        let Isswitching = false;
        if (currentFormation === tokenSettings.arenaFormation) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `当前已是阵容${tokenSettings.arenaFormation}，无需切换`,
            type: "info",
          });
        } else {
          await tokenStore.sendMessageWithPromise(
            tokenId,
            "presetteam_saveteam",
            { teamId: tokenSettings.arenaFormation },
            5000,
          );
          Isswitching = true;
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `成功切换到阵容${tokenSettings.arenaFormation}`,
            type: "info",
          });
        }
        
        const fights = Math.min(3, ticketCount);
        if (fights < 3) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 咸神门票仅剩 ${ticketCount} 张，将执行 ${fights} 次战斗`,
            type: "warning",
          });
        }

        for (let i = 0; i < fights; i++) {
          if (shouldStop.value) break;
          await tokenStore.sendMessageWithPromise(tokenId, "arena_startarea", {});
          let targets;
          try {
            targets = await tokenStore.sendMessageWithPromise(
              tokenId,
              "arena_getareatarget",
              {},
            );
          } catch (err) {
            message.error(`获取竞技场目标失败：${err.message}`);
            break;
          }
          const targetId = pickArenaTargetId(targets);
          if (!targetId) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 未找到可用的竞技场目标`,
              type: "error",
            });
            break;
          }
          try {
            await tokenStore.sendMessageWithPromise(
              tokenId,
              "fight_startareaarena",
              { targetId },
            );
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 竞技场战斗 ${i + 1}/3`,
              type: "info",
            });
            await new Promise((r) => setTimeout(r, delayConfig.battle));
          } catch (e) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 竞技场对决失败: ${e.message || "未知错误"}`,
              type: "error",
            });
          }
        }
        await new Promise((r) => setTimeout(r, delayConfig.battle));
        if (Isswitching) {
          await tokenStore.sendMessageWithPromise(
            tokenId,
            "presetteam_saveteam",
            { teamId: currentFormation },
            5000,
          );
        }
        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== ${token.name} 竞技场战斗已完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 一键竞技场战斗失败: ${error.message || "未知错误"}`,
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
    message.success("批量竞技场战斗结束");
  };

  // 两个补齐入口共用节流和逐账号执行，独立于日常竞技场三次。
  const batchTopUpFish = () => runMonthlyTopUp(deps, "fish");
  const batchTopUpArena = () => runMonthlyTopUp(deps, "arena");

  return {
    batcharenafight,
    batchTopUpFish,
    batchTopUpArena,
  };
}

