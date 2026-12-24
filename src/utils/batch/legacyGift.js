import { recordTaskResult } from "./taskResult.js";
import { withBrowserMutex } from "./browserMutex.js";

const integer = value => {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
export const giftRoleId = value => integer(value) || null;
export const recipientFrom = response => {
  const info = response?.roleInfo ?? response?.role;
  return info?.roleId != null ? info : info?.role;
};
const inventory = role => integer(role?.items?.[37007]?.quantity);
const printable = n => n ?? "未知";

// 功法首季于北京时间 2026-01-16 12:00 开始。按赛季边界校验，不能用最近 28 天代替本季。
const FIRST_SEASON = Date.parse("2026-01-16T12:00:00+08:00");
const SEASON_MS = 28 * 86400000;
const FIRST_PRIVILEGE_CENTS = 3000;
const UNLIMITED_MARKER = 999999999;
const ONCE = 9999;
const seasonOf = ms => Math.floor((ms - FIRST_SEASON) / SEASON_MS) + 1;

// roleLegacy.giftTaskClaim 是已领任务，不同于仅记录进度的 giftTask。
// 实际回包的 value 可能为 3、5、8、1、10，按任务 ID 加成一次，不按数值倍增。
function claimedTasks(claim) {
  const ids = Array.isArray(claim) ? claim : Object.entries(claim || {})
    .filter(([, value]) => value === true || integer(value) > 0).map(([id]) => id);
  return [...new Set(ids.map(integer).filter(id => id >= 1 && id <= 5))].sort((a, b) => a - b);
}

function standardGiftLimit(vip, ids) {
  if (vip == null || vip > 18) return null;
  const base = vip < 5 ? 0 : Math.min(vip, 10) * 100;
  const factor = vip === 0 ? 1 : Math.min(20, 2 * vip);
  return ids.reduce((sum, id) => sum + [0, 50, 100, 120, 30, 150][id] * factor, base);
}

function seasonPrivilege(role, state, now) {
  const amount = integer(role?.statistics?.["legacy:charge"]);
  const raw = integer(role?.statisticsTime?.["legacy:charge"]);
  if (amount == null || amount < FIRST_PRIVILEGE_CENTS) return "缺少本季特权依据";
  if (!raw) return "特权时间缺失";
  const time = raw < 1000000000000 ? raw * 1000 : raw;
  if (time > now || time < FIRST_SEASON || seasonOf(time) !== seasonOf(now)) return "特权时间不在本季";
  if (integer(state?.scheduleId) !== seasonOf(now)) return "赛季编号缺失或不符";
  return "active";
}

// 仅对残卷生效。金色、红色、橙色功法的每日赠送次数不参与计算。
export function giftQuota(role, response, now = Date.now()) {
  const state = response?.roleLegacy ?? response?.role?.roleLegacy;
  const used = state?.sendItemCnt != null ? integer(state.sendItemCnt)
    : integer(state?.sendGiftCnt) === 0 ? 0 : null;
  const server = state?.legacyGiftLimit ?? response?.legacyGiftLimit ?? role?.legacyGiftLimit;
  const flag = state?.giftUnlimited ?? response?.giftUnlimited;
  const active = flag === true || integer(flag) === 1;
  const inactive = flag === false || integer(flag) === 0;
  const vip = integer(role?.vip);
  const ids = claimedTasks(state?.giftTaskClaim);
  const season = seasonOf(now);
  const fields = { used, season, vip, ids };
  const unknown = reason => ({ ...fields, limit: null, remaining: null, unlimited: false,
    estimated: false, reason });
  if (used == null) return unknown("缺少可靠的本赛季已送张数");
  if (flag != null && !active && !inactive) return unknown("无法识别赠礼特权标记");
  const explicit = integer(server);
  if (server != null && explicit == null) return unknown("服务器上限格式异常");
  if ((active && explicit != null && explicit !== UNLIMITED_MARKER) ||
      (inactive && explicit === UNLIMITED_MARKER)) return unknown("特权标记与上限冲突");
  const privilege = seasonPrivilege(role, state, now);
  const inferred = server == null && flag == null && privilege === "active";
  if (active || explicit === UNLIMITED_MARKER || inferred) {
    return { ...fields, limit: null, remaining: null, unlimited: true, estimated: inferred };
  }
  const limit = explicit ?? standardGiftLimit(vip, ids);
  if (limit == null) return unknown("缺少可靠的赛季上限");
  // 已送大于普通上限只能证明资料不一致，不足以判定无限或额度已用完。
  if (used > limit) {
    const note = inactive || explicit != null ? "请核对服务器记录" : privilege;
    return unknown(`已送超过${explicit == null ? "估算" : "返回"}上限 ${limit}，${note}`);
  }
  return { ...fields, limit, remaining: limit - used, unlimited: false, estimated: explicit == null };
}

function describeGiftQuota(stock, quota, preview) {
  const head = `库存 ${stock}，本赛季已送 ${printable(quota.used)}`;
  const details = preview && (quota.reason || (quota.estimated && !quota.unlimited))
    ? `（VIP ${printable(quota.vip)}，已领任务 ${quota.ids.join("/") || "未读到"}）` : "";
  if (quota.reason) return `${head}，赛季额度待核实，${quota.reason}${details}`;
  if (quota.unlimited) return `${head}，赛季残卷不限量${quota.estimated ? "（按本季特权推算）" : "（回包确认）"}`;
  return `${head}，${quota.estimated ? "估算" : ""}赛季上限 ${quota.limit}，剩余额度 ${quota.remaining}${details}`;
}

const result = (status, detail) => ({ status, detail });
const pending = detail => result("warning", "待核验，已阻止自动重发。" + detail);
const activeKey = sender => "xyzw_legacy_pending_v1:" + sender;
const storageFor = deps => deps.giftStorage ?? globalThis.localStorage;
const locked = (deps, key, fn) => (deps.giftMutex ?? withBrowserMutex)(key, fn);

// 同一发件角色只准有一笔未确认的赠送。人工解除与下一次赠送分开。
export async function resolveGiftReview({ sender, raw }, deps = {}) {
  const key = activeKey(sender);
  const item = JSON.parse(raw);
  const text = `角色 ${sender} 上次向 ${item.target} 赠送 ${item.amount} 张，${new Date(item.at).toLocaleString()}`;
  if (!item.uncertain && Date.now() - item.at < 120000)
    return pending("上一笔可能仍在发送，请稍后再核对");
  const confirm = deps.confirmGiftReview ?? (text => window.confirm(`${text}。已在游戏核对结果并确认解除保护吗？本次不会发送。`));
  if (!confirm(text)) return pending(text);
  return locked(deps, key, () => {
    const storage = storageFor(deps);
    if (storage.getItem(key) !== raw) return pending("核验记录已变化，请重新查询");
    storage.removeItem(key);
    return result("skipped", "已人工解除上一笔保护，本轮未发送");
  });
}

async function giveOne(deps, token, plan, log, seen) {
  const { tokenStore: store, shouldStop } = deps;
  const { id } = token;
  const send = (cmd, params) => store.sendMessageWithPromise(id, cmd, params, 5000);
  const { scheduled, target, password, all, amount, preview } = plan;
  const cancelled = () => shouldStop.value || !deps.tokens.value.some(t => t.id === id)
    || (!preview && (scheduled ? giftRoleId(deps.batchSettings.receiverId) !== target || deps.batchSettings.password !== password
      : giftRoleId(deps.recipientIdInput.value) !== target || giftRoleId(deps.recipientInfo.value?.roleId) !== target
        || deps.securityPassword.value !== password || !!deps.giftAll?.value !== all
        || (!all && integer(deps.giftQuantity.value) !== amount)));
  const stopped = () => result("stopped", "已停止或配置发生变化，本轮未发送");
  if (cancelled()) return stopped();
  const role = (await store.sendGetRoleInfo(id))?.role;
  const sender = giftRoleId(role?.roleId);
  if (!sender || (giftRoleId(token.roleId) && giftRoleId(token.roleId) !== sender))
    return result("failed", "发送角色身份无法核对");
  if (!preview && sender === target) return result("skipped", "接收者为当前角色");
  if (seen.has(sender)) return result("skipped", "本批已处理该角色");
  seen.add(sender);
  const key = activeKey(sender);
  const storage = storageFor(deps);
  const previous = storage.getItem(key);
  if (previous != null) {
    const row = pending("角色 " + sender + " 有一笔未确认赠送。请先在游戏核对，再点“只查可赠数量”解除保护");
    if (preview) {
      row.detail = `角色 ${sender} 上次赠送未确认，请在游戏核对后解除保护`;
      row.review = { sender, raw: previous };
    }
    return row;
  }
  const stock = inventory(role);
  if (stock == null) return result("warning", "库存未知，本轮未发送");
  if (!stock) return result("skipped", "库存为 0");
  if (cancelled()) return stopped();
  const state = await send("legacy_getinfo", {});
  const stateId = state?.roleLegacy?.roleId ?? state?.role?.roleId;
  if (stateId != null && giftRoleId(stateId) !== sender) return result("failed", "额度所属角色不匹配");
  const now = deps.giftNow ?? Date.now;
  const quota = giftQuota(role, state, now());
  const summary = describeGiftQuota(stock, quota, preview);
  if (quota.reason) return result("warning", summary + "，本轮未发送");
  const maximum = Math.min(ONCE, stock, quota.unlimited ? ONCE : quota.remaining);
  if (preview) return result("skipped", `${summary}，最多可赠 ${maximum} 张`);
  const count = all ? maximum : amount;
  if (!maximum || count > maximum) return result("skipped", summary + `，最多可赠 ${maximum}，本轮未发送`);
  log(`${summary}，计划向 ${target} 赠送 ${count} 张`);
  if (cancelled()) return stopped();
  const who = recipientFrom(await send("rank_getroleinfo",
    { bottleType: 0, includeBottleTeam: false, isSearch: false, roleId: target }));
  if (giftRoleId(who?.roleId) !== target) return result("failed", "接收角色与目标 ID 不匹配");
  if (cancelled()) return stopped();
  const auth = await send("role_commitpassword", { password, passwordType: 1 });
  if (!auth?.role?.statistics?.["que:wh:tm"] ||
      (auth.role.roleId != null && giftRoleId(auth.role.roleId) !== sender))
    return result("failed", "安全密码或发送角色核验失败");
  if (cancelled()) return stopped();
  const item = { target, amount: count, at: Date.now(),
    owner: globalThis.crypto?.randomUUID?.() ?? String(Math.random()) };
  const raw = JSON.stringify(item);
  const reserved = await locked(deps, key, () => {
    if (storage.getItem(key) != null) return false;
    storage.setItem(key, raw);
    return storage.getItem(key) === raw;
  });
  if (!reserved) return pending("其他页面已有赠送记录，本轮未发送");
  if (!globalThis.indexedDB) await new Promise(resolve => setTimeout(resolve, 0));
  const clear = () => { if (storage.getItem(key) === raw) storage.removeItem(key); };
  if (cancelled()) { clear(); return stopped(); }
  if (seasonOf(now()) !== quota.season) {
    clear();
    return result("warning", "预检后已跨功法赛季，请重新查询，本轮未发送");
  }
  if (storage.getItem(key) !== raw) return pending("本地保护记录已变更，本轮未发送");

  // 从此处起禁止业务重试。先落盘再写入，页面关闭也保留未决证据。
  try {
    const ack = await send("legacy_sendgift", { itemCnt: count, legacyUIds: [], targetId: target });
    if (ack && (ack.code == null || Number(ack.code) === 0) && ack.success !== false
        && (ack.role?.roleId == null || giftRoleId(ack.role.roleId) === sender)) {
      const after = (await store.sendGetRoleInfo(id))?.role;
      if (giftRoleId(after?.roleId) === sender && inventory(after) === stock - count) {
        clear();
        return result("completed", `向 ${target} 赠送 ${count} 张，库存 ${stock} → ${stock - count}`);
      }
    }
  } catch { /* 不将原始回包或异常写入日志 */ }
  try {
    if (storage.getItem(key) === raw) storage.setItem(key, JSON.stringify({ ...item, uncertain: true }));
  } catch { /* 原始占位仍生效 */ }
  return pending(`向 ${target} 赠送 ${count} 张后未能确认库存，请检查游戏记录`);
}

export async function runLegacyGiftBatch(deps, scheduled = false, preview = false) {
  const { selectedTokens, tokens, tokenStatus, isRunning, shouldStop, tokenStore, batchSettings } = deps;
  const ids = [...new Set(selectedTokens.value)];
  if (!ids.length || isRunning.value) { deps.message.warning("请先选择角色并等待当前任务完成"); return []; }
  const target = giftRoleId(scheduled ? batchSettings.receiverId : deps.recipientIdInput.value);
  const password = scheduled ? batchSettings.password : deps.securityPassword.value;
  const all = scheduled || !!deps.giftAll?.value;
  const amount = all ? null : integer(deps.giftQuantity.value);
  const plan = Object.freeze({ scheduled, target, password, all, amount, preview });
  const invalid = preview ? "" : !target || (!scheduled && giftRoleId(deps.recipientInfo.value?.roleId) !== target)
    ? "接收者无效或已变更，请重新查询" : !String(password ?? "").trim() ? "请填写安全密码"
    : !all && (!amount || amount > ONCE) ? "赠送数量须为 1 至 9999 的整数" : "";
  if (invalid) deps.message.warning(invalid);
  isRunning.value = true;
  shouldStop.value = false;
  const seen = new Set();
  try {
    return await Promise.all(ids.map(async id => {
      const token = tokens.value.find(t => t.id === id);
      const log = (text, type = "info") => deps.addLog({ time: new Date().toLocaleTimeString(),
        type, message: `[残卷赠送][${token?.name || id}] ${text}` });
      tokenStatus.value[id] = "waiting";
      let connected = false, row;
      try {
        if (invalid) row = result("failed", invalid);
        else if (!token) row = result("unavailable", "账号已移除");
        else if (shouldStop.value) row = result("stopped", "已停止");
        else {
          await deps.ensureConnection(id);
          connected = true;
          tokenStatus.value[id] = "running";
          row = await giveOne(deps, token, plan, log, seen);
        }
      } catch {
        row = shouldStop.value ? result("stopped", "已停止") :
          result("failed", "连接、预检或本地保护不可用，本轮未发送");
      } finally {
        if (connected) {
          try {
            const close = tokenStore.closeWebSocketConnectionAsync || tokenStore.closeWebSocketConnection;
            await close.call(tokenStore, id);
          } catch {
            if (["completed", "skipped"].includes(row.status)) row.status = "partial";
            row.detail += "，连接关闭失败";
          } finally { deps.releaseConnectionSlot(id); }
        }
      }
      log(row.detail, ["failed", "unavailable"].includes(row.status) ? "error"
        : ["warning", "partial", "stopped"].includes(row.status) ? "warning" : "info");
      const recorded = recordTaskResult(tokenStatus, id, row.status, [row.detail], [], row);
      return preview ? { ...recorded, name: token?.name || id, review: row.review } : recorded;
    }));
  } finally {
    isRunning.value = false;
    deps.currentRunningTokenId.value = null;
  }
}
