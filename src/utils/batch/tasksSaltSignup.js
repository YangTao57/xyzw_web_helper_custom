// 周赛报名。手动和自建计划共用，独立于篝火、盐场战斗及自动周计划。
import { toRaw } from "vue";
import { gameDateKey, gameNow, recordTime } from "../campReadOnly.js";
import { bonfireIdentity } from "./tasksBonfire.js";
import { withBrowserMutex } from "./browserMutex.js";
import { recordTaskResult } from "./taskResult.js";

const WRITE = "legion_signup";
const result = (status, text) => ({ status, text });
const stoppedRow = () => result("stopped", "已停止，未提交报名");
const outside = () => result("skipped", "北京时间周六 08:00 至 18:00 以外，跳过");
const errorCode = error => Number.isSafeInteger(Number(error?.code)) && Number(error.code) !== 0
  ? Number(error.code) : null;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export function saltSignupDay(time = Date.now()) {
  const date = gameNow(time);
  const hour = date.getUTCHours();
  return date.getUTCDay() === 6 && hour >= 8 && hour < 18 ? gameDateKey(time) : null;
}

// 只认当前角色的报名时间。支持秒、毫秒和缺省的空值，未来或异常时间不触发写入。
function marker(role, time) {
  const value = role?.statisticsTime?.["legion:signup"];
  if (value == null || value === 0 || value === "0") return 0;
  if (!/^\d{1,13}$/.test(String(value))) return null;
  const ms = recordTime(value);
  if (!ms || ms > time + 60000) return null;
  return gameDateKey(ms) === gameDateKey(time) ? ms : 0;
}

// 只有同步的“查重 + 登记”进入临界区。IndexedDB 的登记也防止多页 localStorage 可见性延迟。
async function ledger({ storage, env }, key, change) {
  return withBrowserMutex(key, tx => {
    const raw = storage.getItem(key);
    const local = raw === null ? null : JSON.parse(raw);
    const prior = tx?.previous ?? local;
    if ((raw !== null && !local) || (prior != null &&
      (!["pending", "verified", "rejected"].includes(prior.state) || !(prior.roleId > 0)))) {
      throw new Error("报名记录损坏");
    }
    return change(prior, value => {
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, JSON.stringify(value));
      if (storage.getItem(key) !== (value === null ? null : JSON.stringify(value))) throw new Error("写入失败");
      tx?.remember(value);
    });
  }, env);
}

function uncertain(code) {
  return result("warning", "报名待核验" + (code ? "（服务器码 " + code + "）" : "")
    + "，本日不重复提交，请在游戏内核对");
}

export async function runSaltSignup(options) {
  const { send, now = Date.now, stopped = () => false, current = () => true,
    expectedRoleId, seenClubs = new Set() } = options;
  const day = saltSignupDay(now());
  if (stopped()) return stoppedRow();
  if (!day) return outside();
  const ready = () => !stopped() && current() && saltSignupDay(now()) === day;
  const halt = () => stopped() ? stoppedRow() : !current()
    ? result("failed", "账号或连接变更，未提交报名") : outside();
  const request = async (cmd, guard) => {
    const data = await send(cmd, {}, guard);
    if (data?.code != null && Number(data.code) !== 0) throw Object.assign(new Error(cmd), { code: data.code, requestCmd: cmd });
    return data;
  };
  let before, legion, identity;
  try {
    if (!ready()) return halt();
    before = await request("role_getroleinfo");
    const role = before?.role;
    if (!Number.isSafeInteger(role?.roleId) || role.roleId <= 0 ||
        (Number(expectedRoleId) > 0 && String(role.roleId) !== String(expectedRoleId))) {
      return result("failed", "所选账号的角色 ID 缺失或不符，未提交报名");
    }
    if ([0, -1].includes(role.legionId)) return result("skipped", "未加入俱乐部，跳过");
    if (!ready()) return halt();
    legion = await request("legion_getinfo");
  } catch (error) {
    if (stopped()) return stoppedRow();
    const code = errorCode(error);
    if (before && code === 2300070) return result("skipped", "未加入俱乐部，跳过");
    return result("failed", "读取角色或俱乐部失败" + (code ? "（" + code + "）" : "") + "，未提交报名");
  }
  try { identity = bonfireIdentity(before, legion); }
  catch { return result("failed", "角色、俱乐部或团长资料不一致，未提交报名"); }
  const { roleId, legionId, job } = identity;
  if (job !== 1) return result("skipped", (job === 2 ? "副团长" : "非团长账号") + "，仅团长可执行本任务");
  if (!ready()) return halt();
  const key = "xyzw_salt_signup_v1:" + day + ":" + legionId;
  if (seenClubs.has(key)) return result("skipped", "本批次已处理同一俱乐部，跳过");
  const signed = marker(before.role, now());
  if (signed === null) return result("warning", "报名时间异常，未提交，请核对游戏和设备时间");
  let existing;
  try {
    existing = await ledger(options, key, (prior, save) => {
      if (!ready()) return halt();
      if (signed && (!prior || prior.roleId === roleId)) {
        save({ state: "verified", roleId });
        return result("skipped", "当前团长今日已有盐场报名记录，跳过");
      }
      if (prior?.state === "verified") return result("skipped", "本俱乐部今日已有本地核验记录，跳过");
      if (prior?.state === "rejected") return result("failed", "今日报名曾被拒绝（" + prior.code + "），未重复提交");
      if (prior) return uncertain(prior.code);
      save({ state: "pending", roleId });
      return null;
    });
  } catch { return result("failed", "无法核对或保存报名记录，未提交报名"); }
  seenClubs.add(key);
  if (existing) return existing;

  // 只写一次。即便请求超时也优先用新的角色读取判断，绝不根据 code=0 推断成功。
  const finish = value => ledger(options, key, (prior, save) => {
    if (prior?.roleId === roleId && prior.state === "pending") save(value);
  });
  const sentAt = now();
  let issue;
  try {
    if (!ready()) throw Object.assign(new Error("取消报名"), { saltNotSent: true });
    await request(WRITE, ready);
  } catch (error) {
    if (error?.saltNotSent) {
      try { await finish(null); } catch { return uncertain(); }
      return ready() ? result("failed", "发送前请求已过期，未提交报名") : halt();
    }
    issue = error;
  }
  const code = errorCode(issue);
  try {
    // 正常回执后统计字段有可能延迟刷新。最多补读一次角色，不补发报名。
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await (options.sleep || pause)(1200);
      if (!current() || stopped()) return uncertain(code);
      const after = (await request("role_getroleinfo"))?.role;
      if (!current() || after?.roleId !== roleId || after.legionId !== legionId) return uncertain(code);
      const verified = marker(after, now());
      if (verified && gameDateKey(verified) === day && verified >= Math.floor(sentAt / 1000) * 1000) {
        await finish({ state: "verified", roleId });
        return result("completed", "俱乐部 " + legionId + " 盐场报名已回读核实"
          + (issue ? "（回执异常" + (code ? " " + code : "") + "）" : ""));
      }
      if (issue || verified !== 0 || stopped()) break;
    }
    // 两个可能与重复报名/时段有关的码缺实服证据，只提示原码，不直接记成功。
    if (code && ![2300280, 2300290].includes(code) && issue?.requestCmd === WRITE) {
      await finish({ state: "rejected", roleId, code });
      return result("failed", "服务器拒绝报名（" + code + "），未重试");
    }
    if (code) await finish({ state: "pending", roleId, code });
  } catch { /* 保留 pending，后续运行只回查，不重发 */ }
  return uncertain(code);
}

// 借用已连接账号。临时连接不调用会开启主线战斗的 ensureConnection。
async function runOne(d, target, context) {
  const { tokenStore: store, tokens, connectionQueue, batchSettings } = d;
  const { id, roleId } = target;
  const live = () => tokens.value.find(item => item.id === id);
  const account = live();
  if (!account) return result("unavailable", "账号已移除");
  const credential = account.token;
  const client = () => toRaw(store.getWebSocketClient(id));
  const status = () => store.getWebSocketStatus(id);
  const timeout = Math.max(1000, Number(batchSettings.connectionTimeout) || 10000);
  let reserved = false, owned;
  try {
    if (["disconnected", "error"].includes(status())) {
      if (connectionQueue.active >= Math.max(1, Number(batchSettings.maxActive) || 1)
        || !connectionQueue.reserve(id)) return result("failed", "连接名额被占用，未提交报名");
      reserved = true;
      owned = toRaw(await store.createWebSocketConnection(id, credential, account.wsUrl));
      if (!owned || owned !== client()) return result("failed", "未取得临时连接，未提交报名");
      owned.autoReconnectEnabled = false;
    }
    const end = Date.now() + timeout;
    while (!context.stopped() && status() === "connecting" && Date.now() < end) await pause(100);
    const ws = client();
    const socket = ws?.socket;
    const current = () => !!ws && client() === ws && ws.socket === socket && status() === "connected"
      && live()?.token === credential && live()?.roleId === roleId;
    return await runSaltSignup({
      ...context, current, expectedRoleId: roleId,
      send: (cmd, body, guard) => cmd === WRITE
        ? ws.sendWithPromise(cmd, body, 10000, guard)
        : store.sendMessageWithPromise(id, cmd, body, 10000),
    });
  } finally {
    if (reserved) {
      try {
        if (owned && client() === owned) await store.closeWebSocketConnectionAsync(id);
      } catch { d.addLog({ type: "warning", time: new Date().toLocaleTimeString(), message: "[盐场报名] 临时连接清理失败" }); }
      finally { connectionQueue.release(id); }
    }
  }
}

export async function batchSaltSignup(d, ids) {
  const targets = [...new Set(ids)].map(id => {
    const token = d.tokens.value.find(item => item.id === id);
    return { id, name: token?.name || "未命名账号", roleId: token?.roleId };
  });
  if (!targets.length) return [];
  const stopped = () => d.shouldStop.value || d.disposed?.();
  const context = { storage: d.storage, env: d.env, sleep: d.sleep, stopped, seenClubs: new Set(), now: d.now || Date.now };
  const rows = [];
  let lease;
  d.isRunning.value = true;
  try {
    const day = saltSignupDay(context.now());
    if (day && !stopped()) lease = await d.acquireLease();
    for (const target of targets) {
      const { id, name } = target;
      d.currentRunningTokenId.value = id;
      let row;
      if (stopped()) row = stoppedRow();
      else if (!day || saltSignupDay(context.now()) !== day) row = outside();
      else {
        d.tokenStatus.value[id] = "running";
        try { row = await runOne(d, target, context); }
        catch { row = stopped() ? stoppedRow() : result("failed", "账号连接或执行失败，请核对游戏状态"); }
      }
      const { status, text } = row;
      rows.push(recordTaskResult(d.tokenStatus, id, status, [text], [], { verificationRequired: status === "warning" }));
      const type = { completed: "success", warning: "warning", failed: "error", unavailable: "error" }[status] || "info";
      d.addLog({ time: new Date().toLocaleTimeString(), type, message: "[盐场报名][" + name + "] " + text });
    }
    return rows;
  } finally {
    d.currentRunningTokenId.value = null;
    try { if (lease) await d.releaseLease(lease); }
    finally { d.isRunning.value = false; }
  }
}
