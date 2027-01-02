// 仅限手动的 2701011 活动。所有余额、进度、库存和领取记录都取自本号回包。
import { safeError } from "../campReadOnly.js";
import { recordTaskResult } from "./taskResult.js";
import {
  NEW_YEAR_GOLDFISH_ACTIVITY_ID as ACT, DEFAULT_TARGETS as GOAL, BOX_PRIORITY, MISSION_TIERS, ROD_PRICE,
  BUY_BATCH, PACK_ITEM_ID, PACK_OPEN_MAX, bestReachableTier, calcDiamondBuyPlan, getClaimableMissionIds, nextBox, simulateBoxReachablePoints, uint,
} from "./newYearGoldfishConfig.js";

const READ = "role_getroleinfo", CATALOG = "activity_get";
const BUY = "system_buyitem", DRAW = "artifact_lottery", RECRUIT = "hero_recruit";
const OPEN = "item_openbox", OPEN_PACK = "item_openpack", RETURN = "item_batchclaimboxpointreward", CLAIM = "activity_claimtaskreward";
const costs = new Set([BUY, DRAW, RECRUIT, OPEN, OPEN_PACK]);
const prizes = new Set([RETURN, CLAIM]);
const labels = { 1: "招募", 2: "宝箱", 3: "金杆", 4: "盐罐", 5: "金砖" };
const dict = x => !!x && typeof x === "object" && !Array.isArray(x);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ensure = (ok, text) => { if (!ok) throw new Error(text); };

// 两次消耗之间可以穿插只读复核和轮次领奖。复核既不重置计时，也不会挤掉最短间隔。
// 以回包完成为起点，慢响应/后台挂起时宁可延迟，不追发。无下一笔时不补时。
export function createGoldfishPacer({ now = Date.now, random = Math.random, pause = sleep } = {}) {
  let actionAt = 0, openAt = 0, prizeAt = 0, anyAt = 0;
  const jitter = (max = 500) => Math.min(max, Math.floor(random() * (max + 1)));
  return async (cmd, check, send) => {
    const due = Math.max(anyAt, cmd === OPEN ? Math.max(actionAt, openAt) : costs.has(cmd) ? actionAt : prizes.has(cmd) ? prizeAt : 0);
    for (;;) {
      check();
      const left = due - now();
      if (left <= 0) break;
      await pause(Math.min(150, left));
    }
    try { return await send(); }
    finally {
      const end = now();
      anyAt = end + 500;
      if (cmd === OPEN) openAt = end + 3000 + jitter(2000);
      if (costs.has(cmd)) actionAt = end + 2000 + jitter(500);
      if (costs.has(cmd) || prizes.has(cmd)) prizeAt = end + 1000 + jitter(500);
    }
  };
}

function quantity(role, id) {
  ensure(dict(role?.items), "背包缺失");
  const entry = role.items[id];
  if (entry === undefined || entry === null) return 0;
  if (entry?.itemId) ensure(Number(entry.itemId) === id, "道具编号不符");
  // 实服道具扣至 0 时，增量回包中可能省略 quantity 字段（如 { itemId: 0 }），按 0 处理。
  return uint(dict(entry) ? (entry.quantity ?? 0) : entry, "库存 " + id);
}

// 奖励列表与库存变化是两种口径，不相加。只采纳明确标识的物品和正整数数量。
function rewardCount(body, item) {
  const list = body.rewards ?? body.reward;
  if (!Array.isArray(list)) return 0;
  return list.reduce((n, row) => {
    const value = Number(row?.value ?? row?.quantity ?? row?.count);
    return Number(row?.itemId) === item && Number.isSafeInteger(value) && value > 0 ? n + value : n;
  }, 0);
}

function balance(role) {
  const value = role.diamond;
  if (!dict(value)) return uint(value, "金砖余额");
  return uint(uint(value.freeDiamond, "免费金砖") + uint(value.buyDiamond, "付费金砖"), "金砖余额");
}

function timeMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" && !/^\d+$/.test(value)) return Date.parse(value);
  const n = uint(value, "活动时间");
  return n < 1e11 ? n * 1000 : n;
}

function unwrap(reply, cmd) {
  const body = reply?.data ?? reply?.body ?? reply;
  for (const part of [reply, body]) {
    if (part?.code != null && Number(part.code) !== 0)
      throw Object.assign(new Error(cmd + " 返回错误码 " + part.code), { code: Number(part.code), requestCmd: cmd });
  }
  ensure(dict(body), cmd + " 回包缺失");
  return body;
}

const stateOf = role => role?.commonActivityInfo?.[ACT];
const activityStateOf = body => body?.activity?.commonActivityInfo?.[ACT] ?? body?.role?.commonActivityInfo?.[ACT];
const progress = (role, key) => {
  const task = stateOf(role)?.task;
  return uint(task?.[key] === undefined ? 0 : task[key], labels[key] + "进度");
};
const claimed = (role, id) => uint(stateOf(role)?.record?.[id] ?? 0, "领奖记录 " + id) > 0;
const closed = state => !dict(state) || state.isOpen === false || state.isEnd === true || state.ended === true;
const boxStock = role => Object.fromEntries(BOX_PRIORITY.map(({ itemId }) => [itemId, quantity(role, itemId)]));

export async function runNewYearGoldfishAccount({
  send, storage, expectedRole, claimRole = () => true, stopped = () => false, current = () => true,
  now = Date.now, pace = createGoldfishPacer(), log = () => {},
}) {
  let role, roleId, initial, end = Infinity, stage = "读取角色", active = false, pending = false;
  let bought = 0, rods = 0, recruits = 0, points = 0, rounds = 0, confirmed = 0, openedPacks = 0, gained5305 = 0;
  const opened = new Map(BOX_PRIORITY.map(({ itemId }) => [itemId, 0]));
  const byGroup = [0, 0, 0, 0, 0], claimedIds = [];
  const notes = [], warnings = [];
  const tierRewards = { 5303: 0, 5304: 0 };
  let reconciled = false;
  const skip = reason => notes.push(stage + "跳过（" + reason + "）");
  const check = () => {
    ensure(!stopped(), "用户停止");
    ensure(current(), "连接断开或账号已变化");
    ensure(now() < end, "活动已结束");
  };
  const allowed = () => !stopped() && current() && now() < end;
  const call = (cmd, args = {}, beforeSend) => pace(cmd, check, async () => {
    beforeSend?.();
    return unwrap(await send(cmd, args, allowed), cmd);
  });
  function updateTime(info) {
    const start = info.openTime ?? info.startTime;
    if (start != null) ensure(now() >= timeMs(start), "活动尚未开放");
    if (info.endTime != null) end = Math.min(end, timeMs(info.endTime));
    ensure(now() < end, "活动已结束或时间无效");
  }
  async function read() {
    const roleBody = await call(READ);
    const fresh = roleBody.role;
    const id = uint(fresh?.roleId, "角色身份");
    ensure(id > 0 && (!roleId || id === roleId) &&
      (expectedRole == null || expectedRole === "" || String(id) === String(expectedRole)), "角色与所选账号不符");
    roleId = id;
    ensure(dict(fresh.items), "完整角色缺少背包");
    // 实服 role_getroleinfo 不返回 commonActivityInfo，活动进度位于 activity_get 的 activity.commonActivityInfo[ACT]。
    let info = activityStateOf(roleBody);
    let catalogEntry = null;
    if (!dict(info)) {
      const directory = (await call(CATALOG)).activity;
      const rows = Array.isArray(directory?.activity)
        ? directory.activity.filter(a => Number(a?.id ?? a?.activityId) === ACT) : [];
      ensure(rows.length <= 1, "活动目录有重复编号");
      catalogEntry = rows[0] ?? null;
      info = directory?.commonActivityInfo?.[ACT];
      if (!catalogEntry && !dict(info)) return null;
      if (catalogEntry) {
        if (closed(catalogEntry)) return null;
        updateTime(catalogEntry);
      }
      if (info == null && catalogEntry && dict(directory?.commonActivityInfo)) {
        info = { task: {}, record: {} };
      }
    }
    if (closed(info)) return null;
    ensure(dict(info.task), "完整角色缺少活动进度");
    updateTime(info);
    const record = dict(info.record) ? { ...info.record } : info.record;
    const merged = { ...fresh, commonActivityInfo: { [ACT]: { task: { ...info.task }, record } } };
    for (const key of Object.keys(labels)) {
      const count = progress(merged, key);
      if (role) ensure(count >= progress(role, key), labels[key] + "进度倒退");
      else {
        // 不能把已有领奖记录却缺失/倒退的任务当成从零开始。
        const conflict = MISSION_TIERS[key].some(t => t.target > count && claimed(merged, t.missionId));
        ensure(!conflict, labels[key] + "进度低于已领档位");
      }
    }
    return merged;
  }
  async function refresh() {
    const fresh = await read();
    ensure(fresh, "活动已关闭或活动信息丢失");
    role = fresh;
  }
  // 只记录预期进度，不保存 token、回包或背包。超时/刷新页面后必须由本号进度核销。
  const journalKey = key => "xyzw_goldfish_" + ACT + ":" + roleId + ":" + key;
  function ready(key) {
    const name = journalKey(key);
    const mark = storage.getItem(name);
    if (mark === null) return true;
    const expected = uint(mark, "上次未决进度");
    if (expected > 0 && progress(role, key) >= expected) {
      storage.removeItem(name);
      return true;
    }
    warnings.push(labels[key] + "上次操作待核验，未重发，当前 " + progress(role, key) + "，待确认 " + expected);
    return false;
  }
  function mergeDelta(before, key, target, cmd, response) {
    const r = response?.role;
    const nextItems = { ...before.items };
    let hasItemDelta = false;
    if (dict(r?.items)) {
      for (const [k, v] of Object.entries(r.items)) {
        nextItems[k] = v;
        hasItemDelta = true;
      }
    }
    const respAct = activityStateOf(response);
    const prevAct = stateOf(before);
    const nextTask = { ...prevAct.task, ...(dict(respAct?.task) ? respAct.task : {}), [key]: target };
    const nextRecord = dict(prevAct.record)
      ? { ...prevAct.record, ...(dict(respAct?.record) ? respAct.record : {}) }
      : prevAct.record;
    const next = {
      ...before,
      items: nextItems,
      commonActivityInfo: { [ACT]: { task: nextTask, record: nextRecord } },
    };
    if (cmd === BUY && r?.diamond != null) {
      const expected = balance(before) - (target - progress(before, key));
      if (dict(r.diamond) || Number(r.diamond) > 0 || expected === 0) next.diamond = r.diamond;
    }
    if (cmd === OPEN && r?.boxPoint != null && Number(r.boxPoint) > 0) {
      next.boxPoint = r.boxPoint;
    }
    return { next, hasItemDelta };
  }
  async function consume(key, delta, cmd, args, verify) {
    const before = role, target = progress(before, key) + delta, name = journalKey(key);
    try {
      const response = await call(cmd, args, () => {
        storage.setItem(name, String(target));
        pending = true;
        ensure(storage.getItem(name) === String(target), "未决记录未保存");
      });
      if (response.role?.roleId) ensure(Number(response.role.roleId) === roleId, "消耗回包角色不符");
      // 优先直接用本次消耗回包的增量字段核验，避免每抽追加 role_getroleinfo + activity_get 触发 200400 限流。
      const { next, hasItemDelta } = mergeDelta(before, key, target, cmd, response);
      if (hasItemDelta && verify(before, next, response)) {
        role = next;
      } else {
        await refresh();
        ensure(progress(role, key) === target && verify(before, role, response),
          labels[key] + "库存或进度不符，期望进度 " + target + "，实读 " + progress(role, key));
      }
      storage.removeItem(name);
      pending = false;
      confirmed++;
    } catch (error) {
      if (pending && (error.goldfishNotSent || (error.requestCmd === cmd && Number(error.code) > 0))) {
        storage.removeItem(name);
        pending = false;
      }
      throw error;
    }
  }

  async function buyRods() {
    stage = "购竿";
    if (!ready(5)) return;
    const cur = progress(role, 5);
    if (cur >= GOAL.diamondSpend) return skip("金砖已达标");
    if (role.diamond == null) return skip("缺少金砖余额");
    const avail = balance(role);
    const maxAdd = Math.floor(avail / ROD_PRICE) * ROD_PRICE;
    const effectiveGoal = bestReachableTier(5, cur, GOAL.diamondSpend, cur + maxAdd);
    if (!effectiveGoal) return skip("金砖不足下一档，现有 " + avail);
    const plan = calcDiamondBuyPlan(cur, effectiveGoal, avail);
    if (!plan.canBuy) return skip("需 " + plan.costDiamond + " 金砖，差 " + (plan.costDiamond - avail));
    if (effectiveGoal < GOAL.diamondSpend) {
      log("金砖不足冲 " + GOAL.diamondSpend + "，自动降档至最近可达档位 " + effectiveGoal + "（购竿 " + plan.buyCount + " 根，耗 " + plan.costDiamond + " 金砖）");
    } else {
      log("购竿计划 " + plan.buyCount + " 根，预计消耗 " + plan.costDiamond + " 金砖");
    }
    while (bought < plan.buyCount) {
      const n = Math.min(BUY_BATCH, plan.buyCount - bought);
      ensure(balance(role) >= (plan.buyCount - bought) * ROD_PRICE, "金砖不足以继续，停止购买");
      await consume(5, n * ROD_PRICE, BUY, { itemId: 1012, buyNum: n },
        (a, b) => balance(a) - balance(b) === n * ROD_PRICE && quantity(b, 1012) - quantity(a, 1012) === n);
      bought += n;
    }
    if (bought > 0) await refresh();
    log("购入 " + bought + " 根，现有金杆 " + quantity(role, 1012));
  }

  async function useItems(key, goal, item) {
    stage = labels[key];
    if (!ready(key)) return;
    const cur = progress(role, key);
    if (cur >= goal) return skip("已达标");
    const stock = quantity(role, item);
    const effectiveGoal = bestReachableTier(key, cur, goal, cur + stock);
    if (!effectiveGoal) return skip("库存不足下一档，现有 " + stock);
    if (effectiveGoal < goal) {
      log(stage + "不足冲 " + goal + "，自动降档至最近可达档位 " + effectiveGoal + "（进度 " + cur + "/" + effectiveGoal + "）");
    } else {
      log(stage + "开始，进度 " + cur + "/" + effectiveGoal);
    }
    let batch = 0;
    while (progress(role, key) < effectiveGoal) {
      const gap = effectiveGoal - progress(role, key), n = gap >= 30 ? 30 : 1;
      ensure(quantity(role, item) >= gap, stage + "剩余库存不足，停止消耗");
      const verify = (a, b, response) => {
        const returned = quantity(b, item) - quantity(a, item) + n;
        return returned === 0 || (returned > 0 && returned === rewardCount(response, item));
      };
      if (key === 3) {
        await consume(key, n, DRAW, { type: 2, lotteryNumber: n, newFree: false }, verify);
        rods += n;
      } else {
        await consume(key, n, RECRUIT, { recruitNumber: n, recruitType: 1, byClub: false }, verify);
        recruits += n;
      }
      if (++batch % 10 === 0 || progress(role, key) === effectiveGoal) log(stage + "进度 " + progress(role, key) + "/" + effectiveGoal);
    }
    if (batch > 0) await refresh();
  }

  async function collectBoxes() {
    const before = uint(role.boxPoint, "轮次积分");
    await call(RETURN);
    // 领宝箱轮次奖只改变 items 和 boxPoint，不改变活动 task，仅拉 role_getroleinfo 即可。
    const fresh = (await call(READ)).role;
    ensure(dict(fresh?.items), "返箱后角色背包缺失");
    role = { ...fresh, commonActivityInfo: role.commonActivityInfo };
    const after = uint(role.boxPoint, "返箱后轮次积分");
    ensure(after <= before && (before < 500 || after < before), "轮次积分未正常结算");
    if (after < before) rounds++;
  }

  async function openBoxes() {
    stage = "宝箱";
    if (!ready(2)) return;
    const cur = progress(role, 2);
    if (cur >= GOAL.boxPoints) return skip("已达标");
    if (role.boxPoint == null) return skip("缺少轮次积分");
    const plan = simulateBoxReachablePoints(boxStock(role), role.boxPoint, 0);
    const effectiveGoal = bestReachableTier(2, cur, GOAL.boxPoints, cur + plan.maxPoints);
    if (!effectiveGoal) return skip("不足下一档，含整圈返箱保底 " + plan.maxPoints + " 分");
    const gap = effectiveGoal - cur;
    if (effectiveGoal < GOAL.boxPoints) {
      log("宝箱不足冲 " + GOAL.boxPoints + "，自动降档至最近可达档位 " + effectiveGoal + "（需 " + gap + " 分，保底可达 " + plan.maxPoints + " 分）");
    } else {
      log("宝箱需 " + gap + " 分，库存 " + plan.stockPoints + " 分，含整圈返箱保底 " + plan.maxPoints + " 分");
    }
    if (role.boxPoint >= 500 || !plan.stockPoints) await collectBoxes();
    let batch = 0;
    while (progress(role, 2) < effectiveGoal) {
      const next = nextBox(boxStock(role), effectiveGoal - progress(role, 2));
      ensure(next, "返箱后无可用库存，未达目标");
      const { itemId, number } = next, delta = number * next.points;
      await consume(2, delta, OPEN, { itemId, number },
        (a, b) => quantity(a, itemId) - quantity(b, itemId) === number);
      points += delta;
      opened.set(itemId, opened.get(itemId) + number);
      // 满一圈（>= 500 分）或本轮已达目标或当前背包已空时才发一次返箱领奖，减少无效请求。
      if (uint(role.boxPoint, "轮次积分") >= 5000 || (quantity(role, 2004) === 0 && uint(role.boxPoint, "轮次积分") >= 500) || progress(role, 2) >= effectiveGoal || !nextBox(boxStock(role), effectiveGoal - progress(role, 2))) {
        await collectBoxes();
      }
      if (++batch % 10 === 0 || progress(role, 2) >= effectiveGoal)
        log("宝箱进度 " + progress(role, 2) + "/" + effectiveGoal);
    }
    if (batch > 0) await refresh();
  }

  async function rewards() {
    stage = "档位领奖";
    await refresh();
    const state = stateOf(role);
    ensure(dict(state.record), "领取记录缺失，未试领");
    const ids = getClaimableMissionIds(state);
    if (!ids.length) {
      reconciled = true;
      return skip("没有可领档位");
    }
    log("准备领取 " + ids.length + " 档，含已达标盐罐奖励");
    for (const id of ids) {
      if (claimed(role, id)) continue;
      stage = "领奖 " + id;
      const data = await call(CLAIM, { activityId: ACT, missionId: id });
      if (data.role?.roleId) ensure(Number(data.role.roleId) === roleId, "领奖回包角色不符");
      const claimedInfo = activityStateOf(data);
      if (dict(claimedInfo?.record) && uint(claimedInfo.record[id] ?? 0, "领奖记录 " + id) > 0) {
        Object.assign(stateOf(role).record, claimedInfo.record);
      } else {
        await refresh();
        ensure(claimed(role, id), "未确认档位 " + id + "，未重发");
      }
      for (const item of [5303, 5304]) tierRewards[item] += rewardCount(data, item);
      claimedIds.push(id);
      byGroup[Math.floor((id - 101) / 20)]++;
      if (claimedIds.length % 20 === 0) log("已确认领取 " + claimedIds.length + " 档");
    }
    await refresh();
    ensure(claimedIds.every(id => claimed(role, id)), "最终领取记录不一致");
    reconciled = true;
  }

  async function openPacks() {
    stage = "开启活动道具";
    let remain = quantity(role, PACK_ITEM_ID);
    if (remain <= 0) return skip("背包无 " + PACK_ITEM_ID + " 道具");
    log("准备开启 " + PACK_ITEM_ID + " 道具 " + remain + " 个（单次最高 " + PACK_OPEN_MAX + " 个）");
    while (remain > 0) {
      const n = Math.min(PACK_OPEN_MAX, remain);
      const data = await call(OPEN_PACK, { itemId: PACK_ITEM_ID, number: n, index: 0 });
      if (data.role?.roleId) ensure(Number(data.role.roleId) === roleId, "开道具回包角色不符");
      openedPacks += n;
      gained5305 += rewardCount(data, 5305);
      remain -= n;
    }
    await refresh();
    log("已开启 " + PACK_ITEM_ID + " 道具 " + openedPacks + " 个，获得 5305 × " + gained5305);
  }

  try {
    role = await read();
    if (!role) return { status: "skipped", details: ["未找到本期活动或活动已关闭"] };
    if (!claimRole(roleId)) return { status: "skipped", details: ["本批已处理同一角色"] };
    // 有的完整角色只携带 task/record。此时再用现有活动目录核实本期开放时间。
    if (!Number.isFinite(end)) {
      const directory = (await call(CATALOG)).activity;
      const rows = Array.isArray(directory?.activity) ? directory.activity.filter(a => Number(a.id) === ACT) : [];
      if (!rows.length && !dict(directory?.commonActivityInfo?.[ACT]))
        return { status: "skipped", details: ["活动目录中没有本期元旦活动"] };
      ensure(rows.length <= 1, "活动目录有重复编号");
      const entry = rows[0] ?? directory.commonActivityInfo[ACT];
      if (closed(entry)) return { status: "skipped", details: ["活动已关闭"] };
      updateTime(entry);
    }
    initial = [quantity(role, 5303), quantity(role, 5304)];
    active = true;
    for (const step of [buyRods, () => useItems(3, GOAL.goldenRod, 1012),
      () => useItems(1, GOAL.recruit, 1001), openBoxes, rewards, openPacks]) {
      check();
      try { await step(); }
      catch (error) {
        // 仅明确的业务拒绝可结束该子项后继续独立项目。限流或结果不明时停本号。
        if (!pending && costs.has(error.requestCmd) && Number(error.code) > 0
            && ![200400, 400340, 200160, 200760].includes(Number(error.code))) {
          warnings.push(stage + "被拒绝，错误码 " + error.code + "，不重试");
          await refresh();
        } else throw error;
      }
    }
  } catch (error) {
    const reason = safeError(error);
    if (!active && /活动尚未开放|活动已结束/.test(reason))
      return { status: "skipped", details: [reason] };
    warnings.push(stage + "中止，" + reason + (pending ? "，消耗待核验" : "") + "，未自动重发");
  }

  const details = [...notes];
  if (active) {
    const boxes = [...opened.values()].join("/");
    details.push("已确认购竿 " + bought + " 根（" + bought * ROD_PRICE + " 金砖），用金杆 " + rods
      + "，招募 " + recruits + "，开箱 " + points + " 分（铂金/黄金/青铜/木质 " + boxes + "，返箱结算 " + rounds + " 次）");
    details.push("领取 " + claimedIds.length + " 档（招募/宝箱/金杆/盐罐/金砖 " + byGroup.join("/") + "）");
    if (tierRewards[5303] || tierRewards[5304])
      details.push("其中档位回包 5303 " + tierRewards[5303] + "，5304 " + tierRewards[5304]);
    if (openedPacks > 0)
      details.push("已开启 5304 道具 " + openedPacks + " 个（获得 5305 " + gained5305 + "）");
    if (reconciled) {
      const delta = (id, i) => quantity(role, id) - initial[i];
      details.push("本号净增 5303 " + delta(5303, 0) + "，5304 " + delta(5304, 1));
    } else details.push("5303/5304 最终增量待核验");
  }
  const changed = confirmed > 0 || claimedIds.length > 0 || rounds > 0 || openedPacks > 0;
  const status = stopped() ? "stopped" : warnings.length ? (changed ? "partial" : "warning")
    : changed ? "completed" : "skipped";
  return { status, details, warnings, verificationRequired: pending || warnings.length > 0 };
}

export function createTasksNewYearGoldfish(d) {
  const pace = d.pace ?? createGoldfishPacer();
  async function batchNewYearGoldfish(selection = d.selectedTokens.value) {
    const ids = [...new Set(selection)];
    if (!ids.length || d.isRunning.value || d.isBusy?.()) return [];
    const accounts = ids.map(id => {
      const t = d.tokens.value.find(row => row.id === id);
      return { id, name: t?.name, roleId: t?.roleId, token: t?.token };
    });
    const stopped = () => d.shouldStop.value || d.disposed?.();
    const results = [], roles = new Set();
    const claimRole = id => {
      if (roles.has(id)) return false;
      roles.add(id);
      return true;
    };
    const run = async () => {
      let lease;
      try {
        lease = await d.acquireLease(ids);
        for (const id of ids) d.tokenStatus.value[id] = "waiting";
        for (const account of accounts) {
          const { id, token, roleId } = account;
          if (stopped()) {
            results.push(recordTaskResult(d.tokenStatus, id, "stopped", ["未开始"]));
            continue;
          }
          const log = (text, type = "info") => d.addLog({ type, time: new Date().toLocaleTimeString(),
            message: "[元旦金鱼][" + safeError(account.name || "未命名账号") + "] " + text });
          const sameAccount = () => d.tokens.value.some(t => t.id === id && t.token === token && t.roleId === roleId);
          const client = () => d.tokenStore.getWebSocketClient(id);
          let opened = false, ws, result;
          try {
            ensure(token && sameAccount(), "账号已移除或已更新");
            d.currentRunningTokenId.value = id;
            d.tokenStatus.value[id] = "running";
            await d.openReadOnly(id, () => stopped() || !sameAccount());
            opened = true;
            ws = client();
            const socket = ws?.socket;
            const current = () => !!ws && ws === client() && ws.socket === socket &&
              d.tokenStore.getWebSocketStatus(id) === "connected" && sameAccount();
            result = await runNewYearGoldfishAccount({
              stopped, current, log, claimRole, expectedRole: roleId, pace,
              storage: d.storage ?? globalThis.localStorage, now: d.now,
              send: (cmd, args, guard) => ws.sendWithPromise(cmd, args, 10000, { goldfish: guard }),
            });
          } catch (error) {
            result = { status: stopped() ? "stopped" : "failed", details: [safeError(error)] };
          } finally {
            if (opened) {
              try {
                if (client() === ws) await d.closeReadOnly(id);
                else d.releaseConnectionSlot?.(id);
              } catch (error) {
                (result.warnings ??= []).push("连接清理异常 " + safeError(error));
                if (result.status === "completed") result.status = "warning";
              }
            }
          }
          const { status, details, warnings = [], verificationRequired } = result;
          results.push(recordTaskResult(d.tokenStatus, id, status, details, warnings, { verificationRequired }));
          log([...details, ...warnings].join(" ｜ "), ["skipped", "completed"].includes(status) ? "info" : "warning");
        }
      } finally {
        if (lease != null) await d.releaseLease(lease);
      }
      const problems = results.filter(r => !["skipped", "completed"].includes(r.status)).length;
      d.message[problems ? "warning" : "info"]("元旦金鱼结束，共 " + ids.length + " 个账号，异常或中止 " + problems + " 个");
      return results;
    };

    d.isRunning.value = true;
    d.shouldStop.value = false;
    try {
      const locks = d.locks ?? globalThis.navigator?.locks;
      if (!locks?.request) return await run();
      return await locks.request("xyzw-goldfish-2701011", { ifAvailable: true }, lock => {
        if (lock) return run();
        d.message.warning("其他标签页正在执行元旦金鱼，本批未执行");
        return [];
      });
    } finally {
      d.isRunning.value = false;
      d.currentRunningTokenId.value = null;
    }
  }
  return { batchNewYearGoldfish };
}
