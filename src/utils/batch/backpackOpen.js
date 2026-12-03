import { safeError } from "../campReadOnly.js";

export const BACKPACK_CONFIG_KEY = "xyzw_backpack_open_list_v1";
export const PACK_LIMIT = 999;
export const PACK_GAP = 2000;
export const BACKPACK_ITEMS = [
  [3001, "金币礼包"], [3002, "金砖福袋"], [3005, "随机紫将碎片"], [3006, "随机橙将碎片"],
  [3007, "随机红将碎片"], [3008, "精铁福袋"], [3009, "进阶石福袋"], [3010, "晶石福袋"],
  [3011, "白玉福袋"], [3012, "扳手福袋"],
].map(([itemId, name]) => ({ itemId, name }));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const positive = n => Number.isSafeInteger(n) && n > 0;
function integer(value) {
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
}

export function commonBackpackRows() {
  return BACKPACK_ITEMS.map(item => ({ ...item, all: true, quantity: 1 }));
}

export function normalizeBackpackRows(rows) {
  if (!Array.isArray(rows)) throw new Error("背包清单格式无效");
  const seen = new Set();
  return rows.map((row, index) => {
    const itemId = integer(row?.itemId);
    const name = typeof row?.name === "string" ? row.name.trim() : "";
    const qty = integer(row?.quantity);
    const label = "第 " + (index + 1) + " 项";
    if (!name || !positive(itemId)) throw new Error(label + "需要物品名称和正整数 ID");
    if (seen.has(itemId)) throw new Error(label + "的物品 ID " + itemId + " 重复");
    if (typeof row.all !== "boolean" || (!row.all && !positive(qty))) throw new Error(label + "需要选择全部开启或填写正整数数量");
    seen.add(itemId);
    return { name, itemId, all: row.all, quantity: positive(qty) ? qty : 1 };
  });
}

export function createPackQueue({ now = Date.now, pause = sleep } = {}) {
  let tail = Promise.resolve();
  let nextTime = 0;
  return (stopped, action) => {
    const turn = tail.then(async () => {
      while (!stopped() && now() < nextTime) await pause(nextTime - now());
      checkStop(stopped);
      try { return await action(); }
      finally { nextTime = now() + PACK_GAP; }
    });
    tail = turn.catch(() => {});
    return turn;
  };
}
const sharedQueue = createPackQueue();

function checkStop(stopped) {
  if (stopped()) throw Object.assign(new Error("已停止发送后续开包请求"), { stopped: true });
}

// Persist before spending. Losing a tab between send and verification must leave an identifiable operation.
export function createPackJournal(storage) {
  const key = roleId => "xyzw_backpack_open_pending_v1:" + roleId;
  return {
    read(roleId) {
      const raw = storage.getItem(key(roleId));
      if (raw === null) return null;
      const state = JSON.parse(raw);
      if (state?.version !== 1 || state.roleId !== roleId || !Array.isArray(state.rows)) throw new Error("上次开包记录无法核对");
      const seen = new Set();
      for (const row of state.rows) {
        if (!positive(row?.itemId) || seen.has(row.itemId) || typeof row.name !== "string"
          || !Number.isSafeInteger(row.target) || !Number.isSafeInteger(row.confirmed)
          || row.confirmed < 0 || row.target < row.confirmed) throw new Error("上次开包数量记录无效");
        seen.add(row.itemId);
      }
      const p = state.pending;
      if (p !== null) {
        const row = state.rows.find(r => r.itemId === p?.itemId);
        if (!row || !positive(p.before) || !positive(p.number) || p.number > Math.min(PACK_LIMIT, p.before, row.target - row.confirmed)) {
          throw new Error("上次在途批次无法核对");
        }
      }
      return state;
    },
    save(state) { storage.setItem(key(state.roleId), JSON.stringify(state)); },
    clear(roleId) { storage.removeItem(key(roleId)); },
  };
}

function checkRoleReply(reply) {
  const wire = reply?.__dreamDiagnostic;
  const cmd = wire?.responseCmd ?? reply?.cmd;
  const name = typeof cmd === "string" ? cmd.toLowerCase() : cmd;
  const foreignCommand = name != null && name !== "role_getroleinforesp" && name !== "role_getroleinfo";
  const foreignRequest = wire?.requestCmd != null && wire.requestCmd !== "role_getroleinfo";
  const stale = Number(wire?.resp) > 0 && Number(wire.resp) !== Number(wire.requestSeq);
  if (foreignCommand || foreignRequest || stale) {
    const tag = value => typeof value === "string" && /^[a-z0-9_/-]{1,48}$/i.test(value) ? value : "未知";
    const seq = value => value != null && Number.isSafeInteger(Number(value)) ? Number(value) : "无";
    const reason = "库存回包与本次完整角色查询不匹配（回包 " + tag(name) + "，请求序号 " + seq(wire?.requestSeq)
      + "，回包对应序号 " + seq(wire?.resp) + "，匹配方式 " + tag(wire?.matchMode) + "）";
    throw Object.assign(new Error(reason), { mismatchedRoleReply: true });
  }
}

function inventoryFromRead(reply, expectedRole) {
  const role = reply?.role ?? reply?.data?.role;
  const roleId = integer(role?.roleId);
  if (!positive(roleId) || (expectedRole && String(expectedRole) !== String(roleId))) throw new Error("角色身份不匹配或缺失");
  if (!object(role.items)) throw new Error("角色完整查询缺少背包库存");
  return { roleId, items: role.items };
}

function quantityOf(items, id) {
  if (!Object.hasOwn(items, id)) return 0;
  const item = items[id];
  const n = integer(item?.quantity);
  // The map key is authoritative. The game decoder can expose an omitted itemId as zero.
  const echo = integer(item?.itemId);
  if (!object(item) || (echo != null && echo !== 0 && echo !== id) || !Number.isSafeInteger(n) || n < 0) {
    throw new Error("物品 " + id + " 的库存数量或 ID 无效");
  }
  return n;
}

function summarize(state, status, note, verify = false) {
  const rows = state?.rows || [];
  const details = rows.map(row => row.name + " " + row.itemId + " 目标 " + row.target
    + "，已确认 " + row.confirmed + "，待开 " + (row.target - row.confirmed));
  if (note) details.unshift(note);
  return { status, details, warnings: verify ? [note] : [], verificationRequired: verify };
}

export async function runBackpackAccount({ rows, expectedRole, send, journal, write = sharedQueue,
  stopped = () => false, pause = sleep, log = () => {}, claimRole = () => true }) {
  let state, roleId = expectedRole, lastRead = -Infinity;
  async function read() {
    for (let attempt = 0; ; attempt++) {
      const gap = 1000 - (Date.now() - lastRead);
      if (gap > 0) await pause(gap);
      let reply, retryDelay = 0;
      try {
        reply = await send("role_getroleinfo", {});
        if (reply?.code != null && Number(reply.code) !== 0) {
          throw Object.assign(new Error("角色查询返回错误 " + reply.code), { code: reply.code });
        }
        checkRoleReply(reply);
      } catch (error) {
        const code = Number(error?.code);
        const limited = code === 200400;
        if (attempt >= (limited ? 2 : 1) || (code > 0 && !limited)) throw error;
        retryDelay = limited ? 5000 * (attempt + 1) : 1000;
        const reason = error?.mismatchedRoleReply ? safeError(error) : "角色库存查询" + (limited ? "限流" : "未返回");
        log(reason + "，" + retryDelay / 1000 + " 秒后只读复查", "warning");
      } finally { lastRead = Date.now(); }
      if (retryDelay) { await pause(retryDelay); continue; }
      // Identity and inventory errors are terminal. Only the preceding transport step is retryable.
      const snapshot = inventoryFromRead(reply, roleId);
      roleId = snapshot.roleId;
      return snapshot.items;
    }
  }

  async function recover(previous, items) {
    const pending = previous.pending;
    let note = "上次运行中断，本次仅核对上次进度";
    let verify = false;
    if (pending) {
      const { itemId, before, number } = pending;
      const initial = quantityOf(items, itemId);
      await pause(PACK_GAP);
      const current = quantityOf(await read(), itemId);
      if (current !== initial) {
        return summarize(previous, "warning", "上次物品 " + itemId + " 库存仍在变化（" + initial + "→" + current + "），本次仅核对，保留在途记录", true);
      }
      if (!pending.serverCode && current === before - number) {
        previous.rows.find(row => row.itemId === itemId).confirmed += number;
        note += "，已核实物品 " + itemId + " 扣除 " + number + " 个";
      } else {
        verify = true;
        note += (pending.serverCode ? "，服务器此前返回 " + pending.serverCode : "") + "，物品 " + itemId + " 原有 " + before + "，请求 " + number + "，两次库存均为 " + current + "。请核对后再决定是否执行新清单";
      }
    }
    journal.clear(roleId);
    const complete = previous.rows.every(row => row.target === row.confirmed);
    return summarize(previous, verify ? "warning" : complete ? "completed" : "partial", note, verify);
  }

  async function openBatch(row) {
    // Re-read within the shared write queue. Other accounts and UI activity may have run since planning.
    const before = quantityOf(await read(), row.itemId);
    const number = Math.min(PACK_LIMIT, row.target - row.confirmed);
    if (before < number) throw new Error("物品 " + row.itemId + " 开启前库存已降至 " + before + "，本批需要 " + number);
    checkStop(stopped);
    const pending = { itemId: row.itemId, before, number };
    journal.save({ ...state, pending });
    state.pending = pending;
    let responseError = "";
    try {
      const reply = await send("item_openpack", { itemId: row.itemId, number, index: 0 });
      if (Number(reply?.code) > 0) throw Object.assign(new Error("服务器错误 " + reply.code), { code: reply.code });
    } catch (error) {
      responseError = safeError(error);
      if (Number(error?.code) > 0) {
        pending.serverCode = Number(error.code);
        journal.save(state);
      }
    }
    if (responseError) log("物品 " + row.itemId + " 开包响应异常，正在核对库存：" + responseError, "warning");
    // The recorded item_openboxresp contains reward deltas and can omit a consumed source stack.
    let after = quantityOf(await read(), row.itemId);
    if (after !== before - number) {
      await pause(PACK_GAP);
      after = quantityOf(await read(), row.itemId);
    }
    if (pending.serverCode && after === before) {
      journal.clear(roleId);
      state.pending = null;
      throw new Error(row.name + " " + row.itemId + " 被拒绝（" + pending.serverCode + "），复查库存 " + after + "，本笔未扣除");
    }
    if (pending.serverCode || after !== before - number) {
      throw new Error(row.name + " " + row.itemId + " 原有 " + before + "，请求 " + number + "，复查库存 " + after
        + (responseError ? "，开包响应：" + responseError : "") + "。本次已停止，重新执行时先核验这笔");
    }
    row.confirmed += number;
    state.pending = null;
    journal.save(state);
    log(row.name + " " + row.itemId + " 已确认开启 " + number + "（库存 " + before + "→" + after
      + "，本项目标 " + row.confirmed + "/" + row.target + "）", "success");
  }

  try {
    const list = normalizeBackpackRows(rows);
    checkStop(stopped);
    const items = await read();
    if (!claimRole(roleId)) return summarize(null, "skipped", "本批同一角色已由另一条账号记录处理");
    state = journal.read(roleId);
    if (state) return await recover(state, items);
    state = { version: 1, roleId, pending: null, rows: list.map(row => {
      const available = quantityOf(items, row.itemId);
      return { itemId: row.itemId, name: row.name, target: row.all ? available : Math.min(available, row.quantity), confirmed: 0 };
    }) };
    if (!state.rows.some(row => row.target > 0)) return summarize(state, "skipped", "所选物品均无库存");
    for (const row of state.rows) {
      while (row.confirmed < row.target) await write(stopped, () => openBatch(row));
    }
    journal.clear(roleId);
    return summarize(state, "completed");
  } catch (error) {
    const note = safeError(error);
    if (error?.stopped) {
      if (state && !state.pending) journal.clear(roleId);
      return summarize(state, "stopped", note);
    }
    const progress = state?.rows.some(row => row.confirmed > 0);
    const pending = state?.pending;
    const detail = pending ? "待核验 " + pending.itemId + "（本笔 " + pending.number + " 个，发送前 " + pending.before + "）：" + note : note;
    return summarize(state, progress ? "partial" : pending ? "warning" : "failed", detail, true);
  }
}
