import { toRaw } from "vue";

class IdentityReadError extends Error {}

// The normal batch connection initializer also starts a level. Only read role data here.
// Borrow existing connections. Close a temporary one only while it is still ours.
async function readOne(deps, target, fetchIdentityCards, stopped) {
  const { tokenStore: store, tokens, connectionQueue, batchSettings } = deps;
  const { id } = target;
  const live = () => tokens.value.find(t => t.id === id);
  const token = live();
  if (!token) throw new IdentityReadError("账号已移除");
  const client = () => toRaw(store.getWebSocketClient(id));
  const status = () => store.getWebSocketStatus(id);
  const timeout = Math.max(1000, Number(batchSettings.connectionTimeout) || 10000);
  const before = status();
  let reserved = false;
  let owned = null;
  try {
    if (before === "disconnected" || before === "error") {
      const limit = Math.max(1, Number(batchSettings.maxActive) || 1);
      if (connectionQueue.active >= limit || !connectionQueue.reserve(id)) {
        throw new IdentityReadError("连接名额被占用");
      }
      reserved = true;
      owned = toRaw(await store.createWebSocketConnection(id, token.token, token.wsUrl));
      if (!owned || owned !== client()) throw new IdentityReadError("未取得临时连接");
      owned.autoReconnectEnabled = false;
    }
    const current = client();
    const end = Date.now() + timeout;
    while (!stopped() && status() === "connecting" && Date.now() < end) {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    if (stopped()) return;
    if (!current || current !== client() || status() !== "connected") {
      throw new IdentityReadError(status() === "connecting" ? "连接超时" : "连接不可用或已更换");
    }
    if (live()?.token !== token.token) throw new IdentityReadError("账号已移除或凭据已变更");

    // Call the original reader on an already-connected account, one at a time.
    // Its 32 fields, item counts and request timeout stay identical to the Tools card.
    const { results, errors } = await fetchIdentityCards(store, [token]);
    const row = results[0];
    if (!row) throw new IdentityReadError(/超时|timeout/i.test(errors[0]?.error) ? "查询超时" : "未读到角色信息");
    if (current !== client() || live()?.token !== token.token) throw new IdentityReadError("读取期间账号或连接已变更");
    if (!row.角色ID || (Number(target.roleId) > 0 && String(row.角色ID) !== String(target.roleId))) {
      throw new IdentityReadError("返回的角色 ID 缺失或不符");
    }
    return row;
  } finally {
    if (reserved) {
      try {
        if (owned && owned === client()) await store.closeWebSocketConnectionAsync(id);
      } finally {
        connectionQueue.release(id);
      }
    }
  }
}

// Keep the original store order. Snapshot only IDs and labels, never all credentials.
export async function batchExportIdentities(deps) {
  const { isRunning, shouldStop, tokenStatus, currentRunningTokenId, progress, message } = deps;
  if (isRunning.value || deps.disposed()) return;
  const selected = new Set(deps.selectedTokens.value);
  const targets = deps.tokens.value
    .filter(t => t.id != null && selected.delete(t.id))
    .map(({ id, name, roleId }) => ({ id, name, roleId }));
  const total = targets.length;
  const missing = selected.size;
  const stopped = () => shouldStop.value || deps.disposed();
  const log = (text, type = "info") => deps.addLog({
    time: new Date().toLocaleTimeString(), type, message: "[身份牌导出] " + text,
  });
  const notify = (text, type) => {
    if (deps.disposed()) return;
    log(text, type);
    message[type](text);
  };
  if (!total) return notify("没有可导出的已选账号，请重新勾选", "warning");

  const rows = [];
  isRunning.value = true;
  shouldStop.value = false;
  progress.value = { done: 0, total };
  let stage = "加载导出工具";
  try {
    for (const { id } of targets) tokenStatus.value[id] = "waiting";
    if (missing) log("已跳过 " + missing + " 个不存在的账号", "warning");
    log("准备读取 " + total + " 个已选账号");
    // identityExport.js also has a legacy single-sheet writer. Only use the styled writer.
    const [{ fetchIdentityCards }, { exportIdentityExcel }] = await Promise.all([
      import("../identityExport.js"),
      import("../identityExcel.js"),
    ]);
    stage = "读取身份牌";
    for (const target of targets) {
      if (stopped()) break;
      const { id, name } = target;
      currentRunningTokenId.value = id;
      tokenStatus.value[id] = "running";
      try {
        const row = await readOne(deps, target, fetchIdentityCards, stopped);
        if (stopped()) break;
        rows.push(row);
        tokenStatus.value[id] = "completed";
      } catch (error) {
        if (stopped()) break;
        tokenStatus.value[id] = "failed";
        // Do not print transport exceptions or credentials.
        const reason = error instanceof IdentityReadError ? error.message : "连接或读取失败";
        log("[" + (name || "未命名账号") + "] " + reason, "error");
      }
      const done = ++progress.value.done;
      if (done % 5 === 0 && done < total) log("已处理 " + done + "/" + total + "，成功 " + rows.length + "，失败 " + (done - rows.length));
    }
    if (stopped()) {
      for (const { id } of targets) {
        if (tokenStatus.value[id] !== "failed") tokenStatus.value[id] = "stopped";
      }
      return notify("已停止，未生成 Excel", "warning");
    }
    if (!rows.length) return notify("全部 " + total + " 个账号读取失败，未生成 Excel", "error");
    stage = "生成 Excel";
    exportIdentityExcel(rows);
    const failed = total - rows.length;
    notify("已生成 Excel，成功 " + rows.length + " 个，失败 " + failed + " 个" +
      (missing ? "，已跳过 " + missing + " 个失效选择" : ""), failed || missing ? "warning" : "success");
  } catch {
    for (const { id } of targets) tokenStatus.value[id] = "failed";
    notify(stage + "失败，请检查页面和浏览器下载设置", "error");
  } finally {
    currentRunningTokenId.value = null;
    progress.value = null;
    isRunning.value = false;
  }
}
