import { safeError } from "../campReadOnly.js";
import { recordTaskResult } from "./taskResult.js";
import { runStarAccount } from "./starUpgrade.js";

export async function batchStarUpgrade(deps, mode, catalog) {
  const ids = [...new Set(deps.selectedTokens.value)];
  if (!ids.length || deps.isRunning.value) return [];
  const title = mode === "hero" ? "英雄升星" : "图鉴升星";
  const results = new Array(ids.length);
  const stopped = () => deps.shouldStop.value;
  deps.isRunning.value = true;
  deps.shouldStop.value = false;
  ids.forEach(id => { deps.tokenStatus.value[id] = "waiting"; });

  const record = (index, result) => {
    const { status, details, warnings = [], verificationRequired = false } = result;
    results[index] = recordTaskResult(deps.tokenStatus, ids[index], status, details, warnings, { verificationRequired });
  };
  const runAccount = async index => {
    const id = ids[index];
    const token = deps.tokens.value.find(item => item.id === id);
    const log = (message, type = "info") => deps.addLog({ type, time: new Date().toLocaleTimeString(),
      message: "[" + title + "][" + (token?.name || id) + "] " + message });
    if (stopped()) { record(index, { status: "stopped", details: ["已停止，未开始"] }); return; }
    let opened = false, result;
    try {
      if (!token) throw new Error("所选账号已不存在");
      deps.tokenStatus.value[id] = "running";
      await deps.openStarConnection(id, stopped);
      opened = true;
      log("开始核对角色与星级");
      result = await runStarAccount({ mode, catalog, expectedRole: token.roleId, stopped, log,
        send: (cmd, args) => deps.tokenStore.sendMessageWithPromise(id, cmd, args, 8000) });
    } catch (error) {
      const detail = safeError(error);
      result = { status: stopped() ? "stopped" : "failed", details: [detail] };
    } finally {
      if (opened) {
        try { await deps.closeStarConnection(id); }
        catch (error) {
          const detail = "连接清理异常：" + safeError(error);
          result.details.push(detail);
          result.warnings = [...(result.warnings || []), detail];
          if (["completed", "skipped"].includes(result.status)) result.status = "warning";
        }
      }
    }
    record(index, result);
    const labels = { completed: "完成", skipped: "没有可升项", warning: "警告", partial: "部分完成", stopped: "已停止", failed: "失败" };
    log(labels[result.status] + "｜" + result.details.join("；"), ["completed", "skipped"].includes(result.status) ? "info" : "warning");
  };

  try {
    const run = async () => {
      let index = 0;
      const workers = Math.min(ids.length, 2, Math.max(1, Math.floor(Number(deps.batchSettings.maxActive)) || 1));
      await Promise.all(Array.from({ length: workers }, async () => {
        while (index < ids.length) await runAccount(index++);
      }));
    };
    const locks = globalThis.navigator?.locks;
    if (locks?.request) {
      await locks.request("xyzw-batch-star-upgrade-v1", { ifAvailable: true }, async lock => {
        if (lock) return run();
        ids.forEach((_, i) => record(i, { status: "skipped", details: ["其他标签页正在升星，本次未执行"] }));
        deps.message.warning("其他标签页正在升星，本次未执行");
      });
    } else await run();
    const count = status => results.filter(result => result.status === status).length;
    const uncertain = count("warning") + count("partial") + count("failed");
    const text = title + "结束：完成 " + count("completed") + "，跳过 " + count("skipped")
      + "，待核验/异常 " + uncertain + "，停止 " + count("stopped");
    if (uncertain || count("stopped")) deps.message.warning(text);
    else deps.message.info(text);
    return results;
  } catch (error) {
    const detail = "批量任务中断：" + safeError(error);
    ids.forEach((_, i) => { if (!results[i]) record(i, { status: "warning", details: [detail], warnings: [detail], verificationRequired: true }); });
    deps.message.warning(detail);
    return results;
  } finally { deps.isRunning.value = false; deps.currentRunningTokenId.value = null; }
}
