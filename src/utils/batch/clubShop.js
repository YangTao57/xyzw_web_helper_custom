// 商品、扣款道具和奖励来自 2026-12-27 的购买回执。上限是本工具的购买目标。
import { gameDateKey } from "../campReadOnly.js";
import { withBrowserMutex } from "./browserMutex.js";

const SALT = 1019, PET_CURRENCY = 1038;
const goods = {
  6:   { name: "四圣碎片", item: 10101, price: 40, limit: 1 },
  1:   { name: "皮肤币",   item: 1020,  price: 2,  limit: 5 },
  205: { name: "宠物蛋",   item: 37011, price: 1,  limit: 4 },
  202: { name: "红玉",     item: 10003, price: 10, limit: 60 },
};

const uint = n => Number.isSafeInteger(n) && n >= 0;
const dict = obj => !!obj && typeof obj === "object" && !Array.isArray(obj);
const fail = reason => { throw Object.assign(new Error(reason), { shopReason: reason }); };
const remaining = (counts, id) => Math.max(0, goods[id].limit - counts[id]);

// 增量回包的 itemId 可以是 0。完整背包里缺少某件物品表示数量为 0。
export function quantity(role, item, full = false) {
  if (!dict(role?.items)) return null;
  const entry = role.items[item];
  if (entry === undefined) return full ? 0 : null;
  if (entry?.itemId && Number(entry.itemId) !== item) return null;
  const count = entry?.quantity ?? entry;
  return uint(count) ? count : null;
}

export const sumReward = (data, item) => Array.isArray(data?.reward)
  ? data.reward.reduce((n, r) => r?.type === 3 && r.itemId === item && uint(r.value) ? n + r.value : n, 0) : 0;

function idsFor(mode) {
  if (mode === "weekly") return [6, 1];
  if (mode === "eggs" || mode === "jade" || mode === "monthly") return [205, 202];
  fail("未知购买模式");
}

// 每笔回读后重算。低盐锭特例只按本次开始时的余额判断。
export function nextClubPurchase(mode, initial, balance, counts) {
  const ids = idsFor(mode);
  if (!uint(initial) || !uint(balance) || !dict(counts) || ids.some(id => !uint(counts[id])))
    fail("余额或已购次数不完整");
  if (mode === "weekly") {
    if (remaining(counts, 6) && balance >= goods[6].price) return { id: 6, num: 0 };
    const missing = remaining(counts, 1);
    const affordable = Math.floor(balance / goods[1].price);
    if (missing && affordable > 0 && (initial < goods[6].price || affordable >= missing))
      return { id: 1, num: 0 };
    return null;
  }
  const eggs = remaining(counts, 205);
  if (mode !== "jade" && eggs && balance)
    return { id: 205, num: Math.min(balance, eggs) };
  if (mode === "eggs") return null;
  // 单独点红玉只预留未购宠物蛋的额度，不代买蛋。
  const jade = Math.min(remaining(counts, 202), Math.floor((balance - eggs) / goods[202].price));
  return jade > 0 ? { id: 202, num: jade } : null;
}

// 同一角色、同一货币的手动和定时入口共用进度。事务内仅操作本地记录。
// 发送前登记这笔预期达到的已购次数。已有未决时须先从新列表确认该进度，绝不盲发。
async function record(options, key, update) {
  return withBrowserMutex(key, tx => {
    const storage = options.storage ?? globalThis.localStorage;
    const prior = tx?.previous ?? storage.getItem(key);
    const next = update(prior);
    if (next === null) storage.removeItem(key);
    else storage.setItem(key, next);
    if (storage.getItem(key) !== next) fail("无法保存商店进度");
    tx?.remember(next);
    return prior;
  }, options.env);
}

async function reserve(options, key, floor, counts) {
  const ticket = JSON.stringify(floor);
  const prior = await record(options, key, value => {
    if (value !== null) {
      const previous = JSON.parse(value);
      if (!dict(previous) || !Object.keys(previous).length ||
          Object.entries(previous).some(([id, goal]) => !uint(goal) || !uint(counts[id]) || counts[id] < goal))
        fail("已有购买记录未核实，未重发");
    }
    return ticket;
  });
  // 只有队列明确确认未发出时才允许撤销本笔。不能覆盖另一标签页的新进度。
  return () => record(options, key, value => {
    if (value !== ticket) fail("购买进度已变化");
    return prior;
  });
}

export async function runClubShop(options, mode) {
  const { send, stopped = () => false, allowed = () => true, expectedRole, expectedClub,
    claimedRoles, now = Date.now } = options;
  const ids = idsFor(mode);
  const currency = mode === "weekly" ? SALT : PET_CURRENCY;
  const unit = currency === SALT ? "盐锭" : "道具 1038";
  const bought = new Map();
  let roleId, club, stage = "读取角色", unverified = false;
  const ready = () => !stopped() && allowed();
  const summary = () => [...bought].map(([id, n]) => goods[id].name + "×" + n).join("，");
  const result = (status, detail) => ({ status, detail: [summary(), detail].filter(Boolean).join("，") });

  let lastCommand;
  async function request(cmd, params = {}) {
    if (!ready()) throw Object.assign(new Error("cancelled"), { warGuessNotSent: true });
    lastCommand = cmd;
    const data = await send(cmd, params, 8000, ready);
    if (data?.code != null && Number(data.code) !== 0) throw Object.assign(new Error(cmd), { code: Number(data.code) });
    return data;
  }
  async function readRole() {
    const role = (await request("role_getroleinfo"))?.role;
    if (!uint(role?.roleId) || !role.roleId || (roleId && role.roleId !== roleId)
      || (Number(expectedRole) > 0 && String(role.roleId) !== String(expectedRole)))
      fail("角色不匹配");
    if ((roleId && role.legionId !== club) || (expectedClub !== undefined && role.legionId !== expectedClub))
      fail("俱乐部发生变化");
    roleId = role.roleId;
    club = role.legionId;
    const balance = quantity(role, currency, true);
    if (balance === null) fail(unit + "余额无法确认");
    return { role, balance };
  }
  async function readCounts() {
    const counts = (await request("legion_storegoodslist"))?.buyGoods;
    if (!dict(counts) || ids.some(id => !uint(counts[id]))) fail("已购次数不完整");
    return Object.fromEntries(ids.map(id => [id, counts[id]]));
  }

  try {
    let before = await readRole();
    if (claimedRoles?.has(roleId)) return result("skipped", "同一角色本批已处理");
    claimedRoles?.add(roleId);
    if (!Number.isSafeInteger(club) || club <= 0) return result("skipped", "未确认已加入俱乐部，跳过");
    const initial = before.balance;
    if (initial < (mode === "weekly" ? 2 : mode === "jade" ? 10 : 1))
      return result("skipped", unit + " 不足，剩余 " + initial + "，跳过");
    stage = "读取商店";
    let counts = await readCounts();
    const key = ["xyzw_club_shop_v1", roleId, currency, gameDateKey(now())].join(":");
    // 四圣碎片 1 次、皮肤币 5 次，或两个不同的批量商品，成功后计数必须单调增加。
    for (;;) {
      const action = nextClubPurchase(mode, initial, before.balance, counts);
      if (!action) break;
      const { id, num } = action;
      const good = goods[id], n = num || 1;
      stage = "购买" + good.name;
      const owned = quantity(before.role, good.item, true);
      if (owned === null) fail("购买前库存无法确认");
      const cost = good.price * n;
      if (cost > before.balance || n > remaining(counts, id)) fail("余额或目标数量发生变化");
      const expected = { ...counts, [id]: counts[id] + n };
      const undo = await reserve(options, key, expected, counts);
      unverified = true;
      let data;
      try {
        data = await request("legion_storebuygoods", action);
      } catch (error) {
        if (error?.warGuessNotSent) { await undo(); unverified = false; }
        throw error;
      }
      if (data?.role?.roleId && data.role.roleId !== roleId) fail("回执角色不匹配");
      const after = await readRole();
      const fresh = await readCounts();
      const delta = quantity(data?.role, currency);
      const rewardStock = quantity(data?.role, good.item);
      if (sumReward(data, good.item) !== n || after.balance !== before.balance - cost ||
          quantity(after.role, good.item, true) !== owned + n ||
          (delta !== null && delta !== after.balance) || (rewardStock !== null && rewardStock !== owned + n) ||
          data?.buyGoods?.[id] !== expected[id] || ids.some(i => fresh[i] !== expected[i]))
        fail("扣款、奖励、库存或已购次数不一致");
      unverified = false;
      bought.set(id, (bought.get(id) || 0) + n);
      before = after;
      counts = fresh;
    }
    const targets = mode === "jade" ? [202] : mode === "eggs" ? [205] : ids;
    const left = targets.filter(id => remaining(counts, id));
    const money = unit + (bought.size ? " " + initial + "→" : " 剩余 ") + before.balance;
    if (bought.size) {
      const skippedSkins = mode === "weekly" && bought.has(6) && left.includes(1);
      const note = skippedSkins ? "，补齐皮肤币需 " + 2 * remaining(counts, 1) + " 盐锭，已跳过" : "";
      return result("completed", money + note);
    }
    if (!left.length) return result("skipped", "已购满，跳过");
    const why = mode === "jade" && remaining(counts, 205)
      ? "预留宠物蛋额度后不足 10，跳过红玉" : "余额不足，跳过" + left.map(id => goods[id].name).join("、");
    return result("skipped", money + "，" + why);
  } catch (error) {
    if (stopped() && !unverified) return result("stopped", "已停止");
    const why = error?.shopReason || (Number.isSafeInteger(error?.code) ? "服务器码 " + error.code : "请求或进度记录异常");
    const command = Number(error?.code) === 400340 && lastCommand ? "，命令 " + lastCommand : "";
    return result("warning", stage + "待核验（" + why + command + "），已停止后续操作");
  }
}
