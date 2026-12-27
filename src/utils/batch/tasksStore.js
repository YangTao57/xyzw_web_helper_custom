import { warGuessChannel } from "./warGuessRewards.js";
import { openClubSession } from "./clubRequestPacer.js";
import { runDailyBlackMarket } from "./dailyBlackMarket.js";
import { recordTaskResult, taskErrorResult } from "./taskResult.js";

/**
 * 商店类任务
 * 包含: legion_storebuygoods, legionStoreBuySkinCoins, store_purchase, collection_claimfreereward
 */

/**
 * 创建商店类任务执行器
 * @param {Object} deps - 依赖项
 * @returns {Object} 任务函数集合
 */
export function createTasksStore(deps) {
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
    delayConfig,
  } = deps;

  // 两个原有单买入口维持各自的商品和数量，不改成组合周购。
  const runSingleGoods = async (goodId, count, label) => {
    const targets = [...new Set(selectedTokens.value)].map(id => {
      const t = tokens.value.find(row => row.id === id);
      return { id, name: t?.name, token: t?.token, missing: !t };
    });
    if (!targets.length) return;
    isRunning.value = true;
    shouldStop.value = false;
    const stopped = () => shouldStop.value || !!deps.clubDisposed?.();
    const open = deps.openClubConnection ?? (id => ensureConnection(id));
    try {
      for (const { id } of targets) tokenStatus.value[id] = "waiting";
      for (const target of targets) {
        const { id } = target;
        let channel, done = 0, pending = false, owned = false;
        const finish = (status, text) => {
          const detail = label + " " + done + "/" + count + "，" + text;
          recordTaskResult(tokenStatus, id, status, [detail]);
          addLog({ time: new Date().toLocaleTimeString(),
            type: status === "warning" ? "warning" : status === "failed" ? "error" : "info",
            message: "[俱乐部商店][" + (target.name || "已移除账号") + "] " + detail });
        };
        if (stopped()) { finish("stopped", "已停止"); continue; }
        if (target.missing) { finish("unavailable", "账号已移除"); continue; }
        tokenStatus.value[id] = "running";
        try {
          const existing = tokenStore.getWebSocketStatus?.(id) === "connected";
          await openClubSession(deps, target, stopped, open);
          owned = !existing;
          // 仅同一账号直接连买的中间几笔留长间隔，最后一笔恢复常规节奏。
          channel = warGuessChannel(deps, target, stopped, () => done + 1 < count ? "skin" : "shop");
          while (done < count) {
            pending = true;
            const result = await channel.send("legion_storebuygoods", { id: goodId }, 5000);
            if (result?.error) throw new Error(String(result.error));
            if (!result) throw new Error("未收到回执");
            pending = false;
            done++;
          }
          finish("completed", "购买成功");
        } catch (error) {
          const text = String(error?.message || "");
          if (text.includes("俱乐部商品购买数量超出上限")) finish("skipped", "已达购买上限，跳过");
          else if (text.includes("物品不存在")) finish("failed", "盐锭不足或未加入军团");
          else if (pending && !error?.warGuessNotSent) {
            const code = Number(error?.code) || (text.includes("400340") ? 400340 : 0);
            finish("warning", "legion_storebuygoods 待核验" + (code ? "（" + code + "）" : "") + "，已停止本账号购买");
          } else if (stopped()) finish("stopped", "已停止");
          else finish("failed", "账号或连接异常，未发送购买请求");
        } finally {
          if (owned) {
            try {
              if (!channel?.client || tokenStore.getWebSocketClient(id) === channel.client) {
                const close = tokenStore.closeWebSocketConnectionAsync || tokenStore.closeWebSocketConnection;
                await close.call(tokenStore, id);
              }
            } catch {
              addLog({ time: new Date().toLocaleTimeString(), type: "warning", message: "商店临时连接清理失败" });
            } finally { releaseConnectionSlot(id); }
          }
        }
      }
    } finally {
      currentRunningTokenId.value = null;
      isRunning.value = false;
      shouldStop.value = false;
    }
  };

  const legion_storebuygoods = () => runSingleGoods(6, 1, "四圣碎片");
  const legionStoreBuySkinCoins = () => runSingleGoods(1, 5, "皮肤币");

  /**
   * 免费领取珍宝阁每日奖励
   */
  const collection_claimfreereward = async () => {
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
          message: `=== 开始免费领取珍宝阁: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 发送珍宝阁免费领取请求...`,
          type: "info",
        });
        const result = await tokenStore.sendMessageWithPromise(
          tokenId,
          "collection_claimfreereward",
          {},
          5000,
        );

        await new Promise((r) => setTimeout(r, delayConfig.action));

        if (result.error) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 珍宝阁领取失败: ${result.error}`,
            type: "error",
          });
          tokenStatus.value[tokenId] = "failed";
        } else {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 珍宝阁领取成功`,
            type: "success",
          });
          tokenStatus.value[tokenId] = "completed";
        }
      } catch (error) {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 珍宝阁领取过程出错: ${error.message}`,
          type: "error",
        });
        tokenStatus.value[tokenId] = "failed";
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

    currentRunningTokenId.value = null;
    isRunning.value = false;
    shouldStop.value = false;
  };

  /**
   * 黑市一键采购
   */
  const store_purchase = async () => {
    const ids = [...new Set(selectedTokens.value)];
    if (!ids.length || isRunning.value) return [];
    isRunning.value = true;
    shouldStop.value = false;
    ids.forEach(id => { tokenStatus.value[id] = "waiting"; });
    try {
      return await Promise.all(ids.map(async tokenId => {
        const token = tokens.value.find(item => item.id === tokenId);
        if (!token) return recordTaskResult(tokenStatus, tokenId, "unavailable", ["账号已移除"]);
        if (shouldStop.value) return recordTaskResult(tokenStatus, tokenId, "stopped", ["手动停止"]);
        tokenStatus.value[tokenId] = "running";
        let owned = false;
        let outcome;
        try {
          const connected = tokenStore.getWebSocketStatus(tokenId) === "connected";
          await ensureConnection(tokenId);
          owned = !connected;
          outcome = await runDailyBlackMarket({
            tokenId,
            stopped: () => shouldStop.value,
            send: async (cmd, params) => {
              const reply = await tokenStore.sendMessageWithPromise(tokenId, cmd, params, 8000);
              await new Promise(resolve => setTimeout(resolve, delayConfig.command));
              return reply;
            },
          });
        } catch (error) {
          const failure = taskErrorResult(error, error?.marketProgress);
          outcome = { taskStatus: failure.status, detail: failure.detail };
        } finally {
          if (owned) {
            try {
              const close = tokenStore.closeWebSocketConnectionAsync || tokenStore.closeWebSocketConnection;
              await close.call(tokenStore, tokenId);
            } catch (error) {
              outcome = { taskStatus: "warning", detail: (outcome?.detail || "") + "；关闭连接失败：" + error.message };
            } finally { releaseConnectionSlot(tokenId); }
          }
        }
        const { taskStatus, detail } = outcome;
        const type = ["failed", "partial"].includes(taskStatus) ? "error" : taskStatus === "warning" ? "warning" : "info";
        addLog({ time: new Date().toLocaleTimeString(), type, message: `[每日黑市][${token.name || "当前账号"}] ${detail}` });
        return recordTaskResult(tokenStatus, tokenId, taskStatus, [detail], [], outcome);
      }));
    } finally {
      currentRunningTokenId.value = null;
      isRunning.value = false;
    }
  };

  return {
    legion_storebuygoods,
    legionStoreBuySkinCoins,
    store_purchase,
    collection_claimfreereward,
  };
}

