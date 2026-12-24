import { runLegacyGiftBatch } from "./legacyGift.js";
import { runHangUpLegacy, createHangUpTaskContext } from "./hangUpWorkflow.js";
import { recordTaskResult, taskErrorResult } from "./taskResult.js";
/**
 * 功法类任务
 * 包含: batchLegacyClaim, batchLegacyGiftSendEnhanced
 */

/**
 * 创建功法类任务执行器
 * @param {Object} deps - 依赖项
 * @returns {Object} 任务函数集合
 */
export function createTasksLegacy(deps) {
  const {
    selectedTokens,
    tokens,
    tokenStatus,
    isRunning,
    shouldStop,
    ensureConnection,
    releaseConnectionSlot,
    batchSettings,
    tokenStore,
    addLog,
    currentRunningTokenId,
    delayConfig,
  } = deps;

  /**
   * 批量领取功法残卷
   */
  const batchLegacyClaim = async () => {
    const ids = [...new Set(selectedTokens.value)];
    if (!ids.length) return [];
    const context = deps.bottleTaskContext || createHangUpTaskContext();
    isRunning.value = true;
    shouldStop.value = false;
    ids.forEach(id => { tokenStatus.value[id] = "waiting"; });
    try {
      return await Promise.all(ids.map(async tokenId => {
        const token = tokens.value.find(item => item.id === tokenId);
        let result, connectionAttempted = false;
        try {
          if (shouldStop.value) throw Object.assign(new Error("手动停止"), { stopped: true });
          if (!token) result = { status: "unavailable", detail: "账号已移除" };
          else {
            tokenStatus.value[tokenId] = "running";
            result = await runHangUpLegacy({ context, tokenId,
              stopped: () => shouldStop.value,
              isDisconnected: () => ["disconnected", "closed", "error"].includes(tokenStore.getWebSocketStatus?.(tokenId)),
              spacingMs: delayConfig?.command ?? batchSettings.commandDelay,
              // A cached outcome requires no connection and never sends another claim.
              send: async (cmd, params, timeout) => {
                connectionAttempted = true;
                await ensureConnection(tokenId);
                if (shouldStop.value) throw Object.assign(new Error("手动停止"), { stopped: true });
                return tokenStore.sendMessageWithPromise(tokenId, cmd, params, timeout);
              },
            });
          }
        } catch (error) {
          result = taskErrorResult(error);
        } finally {
          try {
            if (connectionAttempted) {
              const close = tokenStore.closeWebSocketConnectionAsync || tokenStore.closeWebSocketConnection;
              await close.call(tokenStore, tokenId);
            }
          } catch (error) {
            result ||= { status: "warning", detail: "结果待核验" };
            if (["completed", "skipped"].includes(result.status)) result.status = "partial";
            result.detail += `；关闭连接失败：${error?.message || "未知原因"}`;
          } finally { releaseConnectionSlot(tokenId); }
        }
        const labels = { completed: "完成", skipped: "跳过", warning: "待核验", partial: "部分异常", failed: "失败", stopped: "已停止", unavailable: "不可用" };
        const recorded = recordTaskResult(tokenStatus, tokenId, result.status, [result.detail], [], result);
        addLog({ time: new Date().toLocaleTimeString(),
          message: `[残卷][${token?.name || tokenId}] ${labels[result.status] || result.status}；${result.detail}`,
          type: ["failed", "partial", "unavailable"].includes(result.status) ? "error" : ["warning", "stopped"].includes(result.status) ? "warning" : "info" });
        return recorded;
      }));
    } finally {
      isRunning.value = false;
      currentRunningTokenId.value = null;
    }
  };

  const batchLegacyGiftSendEnhanced = (scheduled = false) => runLegacyGiftBatch(deps, scheduled);
  return { batchLegacyClaim, batchLegacyGiftSendEnhanced };
}

