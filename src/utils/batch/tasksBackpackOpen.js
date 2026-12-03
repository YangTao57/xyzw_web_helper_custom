import { safeError } from "../campReadOnly.js";
import { normalizeBackpackRows, runBackpackAccount } from "./backpackOpen.js";
import { recordTaskResult } from "./taskResult.js";

const labels = { completed: "完成", skipped: "跳过", partial: "部分完成", failed: "失败", warning: "待核验", stopped: "已停止" };

export async function batchOpenBackpack(deps, configuration) {
  const rows = normalizeBackpackRows(configuration);
  const ids = [...new Set(deps.selectedTokens.value)];
  if (!rows.length || !ids.length || deps.isRunning.value) return [];
  const results = new Array(ids.length);
  const claimedRoles = new Set();
  const stopped = () => deps.shouldStop.value || deps.disposed();
  function claimRole(id) {
    if (claimedRoles.has(id)) return false;
    claimedRoles.add(id);
    return true;
  }
  function record(index, result) {
    const { status, details, warnings = [], verificationRequired = false } = result;
    results[index] = recordTaskResult(deps.tokenStatus, ids[index], status, details, warnings, { verificationRequired });
  }
  async function runAccount(index) {
    const id = ids[index];
    const account = deps.tokens.value.find(token => token.id === id);
    const log = (line, type = "info") => deps.addLog({ type, time: new Date().toLocaleTimeString(),
      message: "[背包开包][" + (account?.name || id) + "] " + line });
    if (stopped()) { record(index, { status: "stopped", details: ["已停止，未开始"] }); return; }
    let opened = false, result;
    try {
      if (!account) throw new Error("所选账号已不存在");
      deps.tokenStatus.value[id] = "running";
      await deps.openReadOnly(id, stopped);
      opened = true;
      result = await runBackpackAccount({ ...deps.runtime, rows, claimRole, expectedRole: account.roleId,
        journal: deps.journal, stopped, log,
        send: (cmd, args) => deps.tokenStore.sendMessageWithPromise(id, cmd, args, 8000) });
    } catch (error) {
      result = { status: stopped() ? "stopped" : "failed", details: [safeError(error)] };
    } finally {
      if (opened) {
        try { await deps.closeReadOnly(id); }
        catch (error) {
          const detail = "关闭连接时发生异常：" + safeError(error);
          result.details.push(detail);
          result.warnings = [...(result.warnings || []), detail];
          if (["completed", "skipped"].includes(result.status)) result.status = "warning";
        }
      }
    }
    record(index, result);
    log(labels[result.status] + "｜" + result.details.join("；"), ["completed", "skipped"].includes(result.status) ? "info" : "warning");
  }

  deps.isRunning.value = true;
  deps.shouldStop.value = false;
  ids.forEach(id => { deps.tokenStatus.value[id] = "waiting"; });
  try {
    const run = async () => {
      const lease = await deps.acquireLease();
      try {
        let index = 0;
        const workers = Math.min(2, ids.length, Math.max(1, Math.floor(Number(deps.batchSettings.maxActive)) || 1));
        await Promise.all(Array.from({ length: workers }, async () => {
          while (index < ids.length) await runAccount(index++);
        }));
      } finally { await deps.releaseLease(lease); }
    };
    if (globalThis.navigator?.locks) {
      await globalThis.navigator.locks.request("xyzw-backpack-open-v1", { ifAvailable: true }, async lock => {
        if (lock) return run();
        const detail = "其他标签页正在开启背包，本批已跳过";
        ids.forEach((_, index) => record(index, { status: "skipped", details: [detail] }));
        deps.message.warning(detail);
      });
    } else await run();
    const counts = Object.keys(labels).map(status => [status, results.filter(result => result.status === status).length]);
    const message = "背包开包结束｜" + counts.filter(([, n]) => n).map(([status, n]) => labels[status] + " " + n).join("，");
    if (results.some(r => !["skipped", "completed"].includes(r.status))) deps.message.warning(message);
    else deps.message.info(message);
  } catch (error) {
    const detail = "背包开包中断：" + safeError(error);
    ids.forEach((_, index) => { if (!results[index]) record(index, { status: "failed", details: [detail] }); });
    deps.message.warning(detail);
  } finally {
    deps.isRunning.value = false;
    deps.currentRunningTokenId.value = null;
  }
  return results;
}
