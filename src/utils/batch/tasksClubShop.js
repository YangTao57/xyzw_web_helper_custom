import { runClubShop } from "./clubShop.js";
import { warGuessChannel } from "./warGuessRewards.js";
import { recordTaskResult } from "./taskResult.js";

const labels = { weekly: "俱乐部周购", eggs: "宠物蛋", jade: "红玉" };
const result = (status, detail) => ({ status, detail });

async function runOne(d, token, mode, stopped, claimedRoles) {
  const { tokenStore: store } = d;
  const { id } = token;
  let owned;
  try {
    if (stopped()) return result("stopped", "已停止");
    const live = d.tokens.value.find(row => row.id === id);
    if (!live || token.missing || live.token !== token.token)
      return result("unavailable", "账号不存在或已更换");
    d.tokenStatus.value[id] = "running";
    const status = store.getWebSocketStatus(id);
    if (status !== "connected") {
      if (!["disconnected", "error"].includes(status)) return result("failed", "连接正忙，未购买");
      await d.openReadOnly(id, stopped);
      owned = store.getWebSocketClient(id);
      if (!owned) return result("failed", "未取得商店连接");
    }
    const { send } = warGuessChannel(d, token, stopped);
    return await runClubShop({ send, expectedRole: token.roleId, stopped, claimedRoles,
      storage: d.storage, now: d.now, env: d.env }, mode);
  } catch {
    return stopped() ? result("stopped", "已停止") : result("failed", "账号连接或读取失败");
  } finally {
    if (owned) {
      try {
        if (store.getWebSocketClient(id) === owned) await d.closeReadOnly(id);
        else d.releaseConnectionSlot(id);
      } catch {
        d.addLog({ time: new Date().toLocaleTimeString(), type: "warning", message: "商店临时连接清理失败" });
      }
    }
  }
}

// 手动调用持有自己的暂停推图凭据。周计划与自建任务沿用外层调度器的凭据。
export async function batchClubShop(d, ids, mode) {
  if (!Object.hasOwn(labels, mode)) throw new Error("购买模式无效");
  const targets = [...new Set(ids)].map(id => {
    const t = d.tokens.value.find(row => row.id === id);
    return t ? { id, name: t.name, roleId: t.roleId, token: t.token } : { id, missing: true };
  });
  if (!targets.length) return [];
  const stopped = () => d.shouldStop.value || !!d.disposed?.();
  const rows = new Array(targets.length);
  const claimedRoles = new Set();
  let index = 0, lease;
  async function worker() {
    while (index < targets.length) {
      const i = index++, token = targets[i];
      const { status, detail } = await runOne(d, token, mode, stopped, claimedRoles);
      const row = recordTaskResult(d.tokenStatus, token.id, status, [detail], [], { verificationRequired: status === "warning" });
      if (status === "completed" || status === "skipped") row.observations = [detail];
      rows[i] = row;
      const type = status === "warning" ? "warning" : ["failed", "unavailable"].includes(status) ? "error" : "info";
      d.addLog({ time: new Date().toLocaleTimeString(), type,
        message: "[" + labels[mode] + "][" + (token.name || "未命名账号") + "] " + detail });
    }
  }
  d.isRunning.value = true;
  try {
    if (!stopped()) lease = await d.acquireLease?.();
    const limit = Math.max(1, Math.floor(Number(d.batchSettings?.maxActive) || 1));
    await Promise.all(Array.from({ length: Math.min(limit, targets.length) }, worker));
    return rows;
  } finally {
    try { if (lease) await d.releaseLease(lease); }
    finally { d.isRunning.value = false; }
  }
}
