import { recordTaskResult, taskErrorResult, isNoClaimableBottle } from "./taskResult.js";
/**
 * 罐子类任务
 * 包含: resetBottles, batchlingguanzi
 */

/**
 * 创建罐子类任务执行器
 * @param {Object} deps - 依赖项
 * @returns {Object} 任务函数集合
 */
export function createTasksBottle(deps) {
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
    addLog({ time: new Date().toLocaleTimeString(), message: `[${id}] ${detail}`,
      type: ["failed", "partial"].includes(status) ? "error" : ["warning", "stopped"].includes(status) ? "warning" : "info" });
  };

  /**
   * 重置罐子
   */
  const resetBottles = async () => {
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
        await ensureConnection(tokenId);

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始重置罐子: ${token.name} ===`,
          type: "info",
        });

        // Execute commands
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 停止计时...`,
          type: "info",
        });
        await tokenStore.sendMessageWithPromise(
          tokenId,
          "bottlehelper_stop",
          {},
          5000,
        );

        await new Promise((r) => setTimeout(r, 500));

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 开始计时...`,
          type: "info",
        });
        await tokenStore.sendMessageWithPromise(
          tokenId,
          "bottlehelper_start",
          {},
          5000,
        );

        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== ${token.name} 重置完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 重置失败: ${error.message}`,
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
    message.success("批量重置罐子结束");
  };

  /**
   * 一键领取盐罐
   */
  const batchlingguanzi = async () => {
    const ids = [...new Set(selectedTokens.value)];
    if (!ids.length) return;
    isRunning.value = true;
    shouldStop.value = false;
    ids.forEach(id => { tokenStatus.value[id] = "waiting"; });
    try {
      await Promise.all(ids.map(async tokenId => {
        if (shouldStop.value) return report(tokenId, "stopped", "手动停止");
        if (!tokens.value.some(t => t.id === tokenId)) return report(tokenId, "unavailable", "账号已移除");
        tokenStatus.value[tokenId] = "running";
        let claimRequested = false;
        try {
          await ensureConnection(tokenId);
          if (shouldStop.value) return report(tokenId, "stopped", "手动停止");
          claimRequested = true;
          await tokenStore.sendMessageWithPromise(tokenId, "bottlehelper_claim", {}, 5000);
          report(tokenId, "completed", "盐罐领取请求已确认成功");
        } catch (error) {
          if (claimRequested && isNoClaimableBottle(error, "bottlehelper_claim")) {
            report(tokenId, "skipped", "无可领取盐罐");
          } else {
            const result = taskErrorResult(error);
            report(tokenId, result.status, result.detail);
          }
        } finally {
          tokenStore.closeWebSocketConnection(tokenId);
          releaseConnectionSlot(tokenId);
        }
      }));
    } finally {
      isRunning.value = false;
      currentRunningTokenId.value = null;
    }
  };

  return {
    resetBottles,
    batchlingguanzi,
  };
}

