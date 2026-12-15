// 机巧化龙 / 巧龙寻宝（2026-12-11 期）。由原凤仪祈愿模块原位迁移改造，不保留旧活动规则。
import { gameDateKey } from "../campReadOnly.js";
import { getGameNow } from "../autoSchedule/activityCycle.js";
import { pickArenaTargetId } from "./connectionManager.js";

// DRAGON_TREASURE_V2_20261215: scoped recovery, daily-first workflow and server-validated mission claims.
export const DRAGON_TREASURE_CONFIG = Object.freeze({
  passActId: 2612111,
  signActId: 2612115,
  freeGoodsActId: 2612114,
  freeGoodsId: 26121141,
  ticketItemId: 5299,
  periodDrawMissionId: 261211142,
  periodDrawTarget: 10,
  arenaMissionId: 261211102,
  arenaTarget: 1,
  saltMissionId: 261211141,
  loginMissionId: 261211101,
  // 10 是统一验证过的领取点，不推断每项最低领取条件。
  dailyDrawTarget: 10,
  dailyDrawMissions: Object.freeze([261211103, 261211104, 261211105]),
  firstDay: "261211",
  lastDailyDay: "261216",
  lastDay: "261217",
  verifiedDailyMissions: Object.freeze([
    [261211101, 1],
    [261211103, 10],
    [261211104, 10],
    [261211105, 10],
  ]),
  unknownPeriodMissionMin: 261211147,
  unknownPeriodMissionMax: 261211159,
  unknownPeriodProbeMinProgress: 60,
  // 同一角色累计 20 时在游戏内手动领取前后独立比对。20 是已确认可领点，不外推最低条件。
  period20MissionId: 261211143,
  cumulative20Ids: Object.freeze([137, 138]),
  // 139–144在累计50的实服快照中已领取；50仅作服务器资格探测起点。145在累计60实测可领。
  cumulativeMilestones: Object.freeze([[135, 10], [136, 10], [137, 20], [138, 20], [139, 50], [140, 50], [141, 50], [142, 50], [143, 50], [144, 50], [145, 60]]),
  // 旧档的可领点不变。
  cumulativeIds: Object.freeze([135, 136]),
  verifiedCumulativeThreshold: 10,
  maxDrawRequests: 10,
  storagePrefix: "xyzw_dragon_treasure_2612111",
});

const PASS = DRAGON_TREASURE_CONFIG.passActId;
const SIGN = DRAGON_TREASURE_CONFIG.signActId;
const FREE_GOODS_ACT = DRAGON_TREASURE_CONFIG.freeGoodsActId;
const FREE_GOODS_ID = DRAGON_TREASURE_CONFIG.freeGoodsId;
const TICKET = DRAGON_TREASURE_CONFIG.ticketItemId;
const PERIOD_DRAW_MISSION = DRAGON_TREASURE_CONFIG.periodDrawMissionId;
const PERIOD_20 = DRAGON_TREASURE_CONFIG.period20MissionId;
const ALL_TIERS = Object.freeze(DRAGON_TREASURE_CONFIG.cumulativeMilestones.map(([id]) => id));
const ARENA_MISSION = DRAGON_TREASURE_CONFIG.arenaMissionId;
const DAILY_TARGET = DRAGON_TREASURE_CONFIG.dailyDrawTarget;
const DAILY_DRAW_IDS = DRAGON_TREASURE_CONFIG.dailyDrawMissions;

const nat = (v) => Number.isSafeInteger(v) && v >= 0;
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function requireState(condition, message) {
  if (!condition)
    throw new Error(message);
}

function validateStorage(storage) {
  requireState(
    storage && typeof storage.getItem === "function"
    && typeof storage.setItem === "function"
    && typeof storage.removeItem === "function",
    "本地未决记录存储不可用，已停止执行",
  );
}

function savePending(storage, key, payload) {
  const serialized = JSON.stringify(payload);
  storage.setItem(key, serialized);
  requireState(storage.getItem(key) === serialized, `未决记录保存失败（${key}）`);
}

function readPending(storage, key) {
  const raw = storage.getItem(key);
  if (raw === null || raw === undefined)
    return null;
  try {
    const parsed = JSON.parse(raw);
    requireState(isPlainObject(parsed), `未决记录格式异常（${key}）`);
    return parsed;
  } catch {
    throw new Error(`未决记录损坏，已停止执行（${key}）`);
  }
}

function isExplicitServerReject(error, cmd) {
  return Boolean(error && Number.isInteger(error.code) && error.code > 0 && error.requestCmd === cmd);
}

export function planNextDraw(todayDraws, tickets) {
  requireState(nat(todayDraws) && nat(tickets), "今日祈愿次数或活动道具数量无效");
  const remaining = Math.max(0, DAILY_TARGET - todayDraws);
  if (!remaining || tickets <= 0)
    return 0;
  if (todayDraws === 0)
    return tickets >= 10 ? 10 : 0;
  return Math.min(1, remaining, tickets);
}

function readDrawProgress(war, lottery, day, previous) {
  const counts = DAILY_DRAW_IDS.map((id) => war.complete[id]);
  const valid = counts.filter(nat);
  if (!valid.length) {
    if (previous && previous.day === day && nat(previous.total) && nat(previous.today)
      && nat(lottery.total) && lottery.total >= previous.total) {
      const inferred = previous.today + (lottery.total - previous.total);
      if (inferred <= DAILY_TARGET)
        return inferred;
    }
    return null;
  }
  const unique = new Set(valid);
  if (unique.size === 1)
    return valid[0];
  if (previous && previous.day === day && nat(previous.total) && nat(previous.today)
    && nat(lottery.total) && lottery.total >= previous.total) {
    const inferred = previous.today + (lottery.total - previous.total);
    if (inferred <= DAILY_TARGET)
      return inferred;
  }
  return null;
}

function confirmDraw(pending, size, today, lottery, sameDay) {
  if (!isPlainObject(pending) || pending.size !== size || !nat(pending.beforeTotal)
    || !nat(lottery.total) || lottery.total < pending.beforeTotal + size)
    return false;
  if (pending.beforeDaily === undefined)
    return true;
  if (!nat(pending.beforeDaily))
    return false;
  return !sameDay || (nat(today) && today >= pending.beforeDaily + size);
}

function readTickets(role) {
  if (!isPlainObject(role?.items))
    return null;
  const entry = role.items[TICKET];
  if (entry === undefined)
    return 0;
  if (!isPlainObject(entry) || !nat(entry.quantity))
    return null;
  return entry.quantity;
}

function parseWarOrder(data, expectedDay) {
  const war = data?.activity?.warOrderActivityInfo?.[PASS];
  requireState(isPlainObject(war), "巧龙寻宝战令状态缺失");
  const completeValid = isPlainObject(war.complete);
  const taskClaimedValid = isPlainObject(war.taskClaimed);
  const rewardClaimedValid = isPlainObject(war.rewardClaimed);
  const complete = completeValid ? war.complete : {};
  const taskClaimed = taskClaimedValid ? war.taskClaimed : {};
  const rewardClaimed = rewardClaimedValid
    && Object.values(war.rewardClaimed).every(nat) ? war.rewardClaimed : {};
  requireState(nat(war.dailyTime) && war.dailyTime > 0, "战令 dailyTime 无效");
  const serverDay = gameDateKey(war.dailyTime * 1000);
  requireState(serverDay === expectedDay, `战令所属服务器日（${serverDay}）与当前日（${expectedDay}）不一致`);
  return {
    ...war,
    complete,
    taskClaimed,
    rewardClaimed,
    completeValid,
    taskClaimedValid,
    rewardClaimedValid: rewardClaimedValid && Object.values(war.rewardClaimed).every(nat),
  };
}

function parseLotteryInfo(data) {
  const info = data?.lotteryInfo;
  if (!isPlainObject(info)) {
    return {
      total: null,
      fragProgress: null,
      claimed: {},
      claimedMapValid: false,
      boxPackIdList: [],
    };
  }
  const total = nat(info.lotteryNum) ? info.lotteryNum : null;
  const fragProgress = nat(info.fragProgress) ? info.fragProgress : null;
  const rawClaimedMap = info.cumulativeClaimedMap;
  const claimedMapValid = isPlainObject(rawClaimedMap)
    && Object.values(rawClaimedMap).every((value) => typeof value === "boolean");
  const claimed = {};
  if (isPlainObject(rawClaimedMap)) {
    for (const [id, value] of Object.entries(rawClaimedMap)) {
      if (typeof value === "boolean")
        claimed[id] = value;
    }
  }
  return {
    total,
    fragProgress,
    claimed,
    claimedMapValid,
    boxPackIdList: Array.isArray(info.boxPackIdList) ? [...info.boxPackIdList] : [],
  };
}

function validateSignRecord(record) {
  if (!isPlainObject(record))
    return null;
  for (const [slot, ts] of Object.entries(record)) {
    requireState(
      /^\d+$/.test(slot) && nat(ts) && ts < 10_000_000_000,
      `签到记录键或时间戳无效（${slot}）`,
    );
  }
  return record;
}

function isSignedToday(record, day) {
  if (!isPlainObject(record))
    return false;
  return Object.values(record).some((ts) => nat(ts) && ts > 0 && gameDateKey(ts * 1000) === day);
}

function extractFreeGoodsRecord(catalog) {
  const common = catalog?.commonActivityInfo;
  if (!isPlainObject(common))
    return null;
  const record = common[FREE_GOODS_ACT]?.record;
  return isPlainObject(record) ? record : null;
}

function isFreeGoodsClaimed(record) {
  if (!isPlainObject(record))
    return null;
  if (!Object.hasOwn(record, FREE_GOODS_ID))
    return false;
  const val = record[FREE_GOODS_ID];
  requireState(nat(val) || typeof val === "boolean", "免费道具限购记录值无效");
  return Boolean(val);
}

function passProgress(before, after) {
  if (!isPlainObject(before) || !isPlainObject(after))
    return false;
  const nonDecreasing = Object.keys(before).every((id) => nat(after[id] ?? 0) && (after[id] ?? 0) >= before[id]);
  const increased = Object.entries(after).some(([id, n]) => nat(n) && n > (before[id] ?? 0));
  return nonDecreasing && increased;
}

function summarizeReward(rewardList) {
  if (!Array.isArray(rewardList) || !rewardList.length)
    return "无奖励明细";
  return rewardList
    .filter((item) => isPlainObject(item) && nat(item.itemId) && nat(item.value))
    .map((item) => `道具${item.itemId}×${item.value}`)
    .join("、") || "已到账";
}

function assertTaskClaimedBool(war, missionId) {
  const val = war.taskClaimed[missionId];
  requireState(val === undefined || typeof val === "boolean", `任务 ${missionId} 的 taskClaimed 类型异常`);
  return val === true;
}

export async function runDragonTreasure({
  send,
  storage,
  now = Date.now,
  stopped = () => false,
  log = () => {},
  onStatus = () => {},
  expectedRole,
}) {
  validateStorage(storage);
  const start = now();
  const day = gameDateKey(start);
  if (day < DRAGON_TREASURE_CONFIG.firstDay || day > DRAGON_TREASURE_CONFIG.lastDay) {
    onStatus("skipped");
    return "不在本期活动日期范围，已跳过";
  }

  const warnings = [];
  const addWarning = (message) => {
    if (message && !warnings.includes(message))
      warnings.push(message);
  };
  const check = () => {
    requireState(!stopped(), "用户已停止");
    requireState(gameDateKey(now()) === day, "已跨服务器活动日，请重新执行");
  };
  const call = (cmd, body = {}) => {
    check();
    return send(cmd, body);
  };
  const isControlAbort = (error) => /用户已停止|已跨服务器活动日/.test(String(error?.message || error));

  // 1. 角色身份是全局前置条件；库存缺失只暂停消费，不阻断签到和领奖。
  const role = (await call("role_getroleinfo"))?.role;
  requireState(nat(role?.roleId) && role.roleId > 0, "角色身份未确认");
  const roleId = role.roleId;
  if (expectedRole !== undefined && expectedRole !== null && expectedRole !== "")
    requireState(String(roleId) === String(expectedRole), "实服角色与所选账号不匹配");
  let tickets = readTickets(role);

  const readRoleTickets = async () => {
    const fresh = (await call("role_getroleinfo"))?.role;
    requireState(fresh?.roleId === roleId, "回读角色身份不符");
    return readTickets(fresh);
  };

  const baseKey = `${DRAGON_TREASURE_CONFIG.storagePrefix}:${roleId}`;
  const dayKey = `${baseKey}:day:${day}`;
  const periodKey = `${baseKey}:period`;
  const signPendingKey = `${dayKey}:sign`;
  const freeGoodsPendingKey = `${dayKey}:freeGoods`;
  const drawPendingKey = (size, date = day) => `${baseKey}:day:${date}:draw:${size}`;
  const arenaPendingKey = `${dayKey}:arena`;
  const dailyTaskPendingKey = (missionId) => `${dayKey}:task:${missionId}`;
  const periodTaskPendingKey = (missionId) => `${periodKey}:task:${missionId}`;
  const missionProbeKey = (missionId, isPeriod) => `${isPeriod ? periodKey : dayKey}:probe:${missionId}`;
  const cumulativePendingKey = (id) => `${periodKey}:cumulative:${id}`;
  const passPendingKey = `${periodKey}:passReward`;
  const passRevisionKey = `${periodKey}:passRevision`;
  const progressKey = `${periodKey}:drawProgress`;

  const safePending = (key, label) => {
    try {
      return readPending(storage, key);
    } catch (error) {
      addWarning(`${label}未决记录损坏，已暂停该步骤：${error.message}`);
      return { __invalid: true };
    }
  };
  const safeSavePending = (key, payload, label) => {
    try {
      savePending(storage, key, payload);
      return true;
    } catch (error) {
      addWarning(`${label}未决记录无法保存，已跳过该操作：${error.message}`);
      return false;
    }
  };

  // 2. 读取活动、战令与祈愿。活动未开放才整体跳过。
  const readCatalog = async () => {
    const catalog = (await call("activity_get"))?.activity;
    requireState(isPlainObject(catalog?.warOrderActivityInfo), "活动目录缺失");
    return catalog;
  };
  let catalog = await readCatalog();
  if (!isPlainObject(catalog.warOrderActivityInfo[PASS])) {
    onStatus("skipped");
    log("活动未开放，已跳过");
    return "巧龙寻宝当前未开放，跳过";
  }

  let war = parseWarOrder(await call("activity_warorderget", { actId: PASS }), day);
  const confirmedMissions = new Set(
    Object.entries(war.taskClaimed).filter(([, value]) => value === true).map(([id]) => id),
  );
  const blockedMissionIds = new Set();
  const blockedCumulativeIds = new Set();
  const attemptedMissions = new Set();
  let lottery = parseLotteryInfo(await call("activity_getlotteryinfo", {}));
  let lastLottery = lottery;
  let lotteryStateTrusted = true;

  const getWar = async () => {
    const next = parseWarOrder(await call("activity_warorderget", { actId: PASS }), day);
    for (const id of confirmedMissions) {
      if (next.taskClaimed[id] !== true) {
        blockedMissionIds.add(id);
        addWarning(`任务 ${id} 的已领取记录回读不一致，本轮不重复领取该任务`);
      }
    }
    for (const [id, value] of Object.entries(next.taskClaimed)) {
      if (value === true)
        confirmedMissions.add(id);
    }
    war = next;
    return war;
  };

  const getLottery = async () => {
    const next = parseLotteryInfo(await call("activity_getlotteryinfo", {}));
    if (!nat(next.total)) {
      lotteryStateTrusted = false;
      addWarning("累计祈愿次数 lotteryNum 缺失或无效，暂停抽奖和累计奖励操作；其他任务继续");
      return lastLottery;
    }
    if (nat(lastLottery.total) && next.total < lastLottery.total) {
      lotteryStateTrusted = false;
      addWarning("累计祈愿次数回读发生回退，暂停抽奖和累计奖励操作；其他任务继续");
      return lastLottery;
    }
    lotteryStateTrusted = true;
    for (const id of ALL_TIERS) {
      if (lastLottery.claimed[id] === true && next.claimed[id] !== true) {
        blockedCumulativeIds.add(String(id));
        next.claimed[id] = true;
        addWarning(`累计奖励 ${id} 的已领取记录回读不一致，本轮不重复领取该档`);
      }
    }
    if (!next.claimedMapValid) {
      addWarning("累计奖励领取表缺失或格式异常，仅暂停累计奖励核验；抽奖次数仍以 lotteryNum 为准");
    }
    lastLottery = next;
    lottery = next;
    return lottery;
  };

  const initialTotal = lottery.total;
  const dailyMode = day <= DRAGON_TREASURE_CONFIG.lastDailyDay;
  let today = null;
  let drawStateTrusted = true;
  let drawBlocked = false;

  function checkProgress() {
    const last = safePending(progressKey, "祈愿进度");
    if (last?.__invalid) {
      today = null;
      drawStateTrusted = false;
      drawBlocked = true;
      return false;
    }
    const current = readDrawProgress(war, lottery, day, last);
    if (!nat(current)) {
      today = null;
      drawStateTrusted = false;
      addWarning("今日祈愿进度缺失或不一致，暂停抽奖；签到、任务和领奖继续");
      return false;
    }

    let consistent = true;
    if (day === DRAGON_TREASURE_CONFIG.firstDay && nat(lottery.total) && current !== lottery.total)
      consistent = false;
    if (current === 0 && DAILY_DRAW_IDS.some((id) => war.taskClaimed[id] === true))
      consistent = false;
    if (last) {
      const validLast = nat(last.total) && nat(last.today) && last.today <= DAILY_TARGET
        && typeof last.day === "string" && /^\d{6}$/.test(last.day)
        && last.day >= DRAGON_TREASURE_CONFIG.firstDay && last.day <= day;
      if (!validLast) {
        consistent = false;
      } else if (last.day === day) {
        consistent = current >= last.today
          && lottery.total - last.total === current - last.today;
      } else {
        consistent = lottery.total >= last.total + current;
      }
    }
    today = current;
    drawStateTrusted = consistent && lotteryStateTrusted && nat(lottery.total);
    if (!consistent)
      addWarning("今日进度与已确认的历史进度不一致，暂停抽奖；其他任务继续");
    return drawStateTrusted;
  }

  const rememberProgress = () => {
    if (!drawStateTrusted || !nat(today))
      return false;
    const ok = safeSavePending(progressKey, { day, total: lottery.total, today }, "祈愿进度");
    if (!ok)
      drawBlocked = true;
    return ok;
  };

  const refreshDrawState = async () => {
    tickets = await readRoleTickets();
    await getLottery();
    await getWar();
    check();
    checkProgress();
    if (!nat(tickets))
      addWarning("5299库存暂不可确认，暂停抽奖；其他任务继续");
  };

  checkProgress();
  const initialToday = today;
  let signRecord = null;
  try { signRecord = validateSignRecord(catalog.commonActivityInfo?.[SIGN]?.record); }
  catch (error) { addWarning(`签到记录无效，跳过签到：${error.message}`); }
  let freeGoodsRecord = extractFreeGoodsRecord(catalog);
  let signStatus = "状态待核验";
  let freeGoodsStatus = "状态待核验";
  let signBlocked = false;
  let freeGoodsBlocked = false;
  let arenaBlocked = false;
  let passBlocked = false;

  let singleDraws = 0;
  let tenDraws = 0;
  let drawRequests = 0;
  let tasksClaimedCount = 0;
  let arenaExecuted = 0;
  let cumulativeClaimedCount = 0;
  let passClaimedCount = 0;
  const passRewards = [];

  log(`开始：角色与活动已确认（5299库存 ${nat(tickets) ? tickets : "待核验"}，今日祈愿 ${nat(today) ? today : "待核验"}/${DAILY_TARGET}，累计祈愿 ${lottery.total}）`);

  // 3. 逐类核销旧未决。一个操作未决只冻结该操作，不冻结整个活动。
  const pendingSign = safePending(signPendingKey, "签到");
  if (pendingSign) {
    if (!pendingSign.__invalid && signRecord && isSignedToday(signRecord, day))
      storage.removeItem(signPendingKey);
    else {
      signBlocked = true;
      addWarning("上次签到结果待核验，本轮不重复签到；其他任务继续");
    }
  }

  const pendingFreeGoods = safePending(freeGoodsPendingKey, "免费道具");
  if (pendingFreeGoods) {
    let claimed = false;
    try { claimed = !pendingFreeGoods.__invalid && isFreeGoodsClaimed(freeGoodsRecord) === true; }
    catch { claimed = false; }
    if (claimed)
      storage.removeItem(freeGoodsPendingKey);
    else {
      freeGoodsBlocked = true;
      addWarning("上次免费道具领取结果待核验，本轮不重复领取该商品；其他任务继续");
    }
  }

  const unresolvedDraws = [];
  let corruptDrawPending = false;
  for (let date = Number(DRAGON_TREASURE_CONFIG.firstDay); date <= Number(day); date++) {
    for (const size of [1, 10]) {
      const key = drawPendingKey(size, String(date));
      const pending = safePending(key, "祈愿");
      if (pending?.__invalid) {
        corruptDrawPending = true;
      } else if (pending) {
        unresolvedDraws.push({ key, pending, size, sameDay: String(date) === day });
      }
    }
  }
  if (corruptDrawPending || unresolvedDraws.length > 1) {
    drawBlocked = true;
    addWarning("存在损坏或多笔未决祈愿记录，暂停本轮抽奖；其他任务继续");
  } else if (unresolvedDraws.length === 1) {
    const { key, pending, size, sameDay } = unresolvedDraws[0];
    if (confirmDraw(pending, size, today, lottery, sameDay)) {
      storage.removeItem(key);
      rememberProgress();
      log(`祈愿：已通过累计次数和当日进度核销上次 times=${size} 未决记录`);
    } else {
      drawBlocked = true;
      addWarning(`上次祈愿（times=${size}）结果待核验，暂停后续抽奖；签到、竞技场和领奖继续`);
    }
  } else {
    rememberProgress();
  }

  for (const id of ALL_TIERS) {
    const key = cumulativePendingKey(id);
    const probeKey = `${periodKey}:cumulativeProbe:${id}`;
    const pending = safePending(key, `累计奖励 ${id}`);
    if (!pending)
      continue;
    if (!pending.__invalid && lottery.claimedMapValid && lottery.claimed[id] === true) {
      storage.removeItem(key);
      storage.removeItem(probeKey);
    } else {
      blockedCumulativeIds.add(String(id));
      addWarning(`累计奖励 ${id} 上次结果待核验，本轮跳过该档；其他奖励继续`);
    }
  }

  const knownMissionIds = [
    DRAGON_TREASURE_CONFIG.loginMissionId,
    ARENA_MISSION,
    ...DAILY_DRAW_IDS,
    PERIOD_DRAW_MISSION,
    PERIOD_20,
    ...Array.from({ length: DRAGON_TREASURE_CONFIG.unknownPeriodMissionMax - DRAGON_TREASURE_CONFIG.unknownPeriodMissionMin + 1 }, (_, i) => DRAGON_TREASURE_CONFIG.unknownPeriodMissionMin + i),
  ];
  for (const missionId of knownMissionIds) {
    const isPeriod = missionId === PERIOD_DRAW_MISSION || missionId === PERIOD_20
      || missionId >= DRAGON_TREASURE_CONFIG.unknownPeriodMissionMin;
    const key = isPeriod ? periodTaskPendingKey(missionId) : dailyTaskPendingKey(missionId);
    const pending = safePending(key, `任务 ${missionId}`);
    if (!pending)
      continue;
    if (!pending.__invalid && war.taskClaimed[missionId] === true) {
      storage.removeItem(key);
    } else {
      blockedMissionIds.add(String(missionId));
      addWarning(`任务 ${missionId} 上次领奖结果待核验，本轮跳过该任务；其他任务继续`);
    }
  }

  const pendingArena = safePending(arenaPendingKey, "竞技场");
  if (pendingArena) {
    if (!pendingArena.__invalid && (war.taskClaimed[ARENA_MISSION] === true
      || (nat(war.complete[ARENA_MISSION]) && war.complete[ARENA_MISSION] >= DRAGON_TREASURE_CONFIG.arenaTarget))) {
      storage.removeItem(arenaPendingKey);
    } else {
      arenaBlocked = true;
      addWarning("上次竞技场挑战结果待核验，本轮不重复挑战；其他任务继续");
    }
  }

  const pendingPass = safePending(passPendingKey, "通行证");
  if (pendingPass) {
    if (!pendingPass.__invalid && passProgress(pendingPass.beforeRewardClaimed, war.rewardClaimed)) {
      storage.removeItem(passPendingKey);
      if (typeof pendingPass.revision === "string")
        storage.setItem(passRevisionKey, pendingPass.revision);
    } else {
      passBlocked = true;
      addWarning("上次通行证领奖结果待核验，本轮不重复领取；其他任务继续");
    }
  }

  // 4. 每日签到（仅当天 patchDay=0）。状态缺失只跳过签到。
  if (signRecord) {
    if (isSignedToday(signRecord, day)) {
      signStatus = "今日已领取";
      log("签到：今日已领取");
    } else if (signBlocked) {
      signStatus = "上次请求待核验";
    } else {
      const saved = safeSavePending(signPendingKey, { activityId: SIGN, patchDay: 0, day, at: now() }, "签到");
      if (!saved) {
        signBlocked = true;
        signStatus = "未执行（未决记录保存失败）";
      } else {
        try {
          const response = await call("activity_claimsignreward", { activityId: SIGN, patchDay: 0 });
          if (response?.code && response.code !== 0)
            addWarning(`签到请求返回 ${response.code}，重新读取签到状态`);
        } catch (error) {
          if (isControlAbort(error)) throw error;
          if (isExplicitServerReject(error, "activity_claimsignreward")) {
            storage.removeItem(signPendingKey);
            addWarning(`签到请求被服务器拒绝（${error.code}），其他任务继续`);
          }
        }
        try {
          catalog = await readCatalog();
          signRecord = validateSignRecord(catalog.commonActivityInfo?.[SIGN]?.record);
          tickets = await readRoleTickets();
        } catch (error) {
          if (isControlAbort(error)) throw error;
          addWarning(`签到独立回读失败：${error.message}`);
        }
        if (signRecord && isSignedToday(signRecord, day)) {
          storage.removeItem(signPendingKey);
          signStatus = "本次已领取";
          log("签到：已领取");
        } else {
          signBlocked = true;
          signStatus = "结果待核验";
          addWarning("签到结果待核验，保留未决记录；其他任务继续");
        }
      }
    }
  } else {
    signStatus = "记录缺失，跳过";
    addWarning("签到记录缺失，无法判断是否已签到；跳过签到但继续其他任务");
  }

  // 5. 保留已验证的免费道具领取；不因该记录缺失而阻断活动。
  let freeClaimedBefore = null;
  try { freeClaimedBefore = isFreeGoodsClaimed(freeGoodsRecord); }
  catch (error) { addWarning(`免费道具记录无效：${error.message}`); }
  if (freeClaimedBefore === true) {
    freeGoodsStatus = "已领取";
  } else if (freeClaimedBefore === null) {
    freeGoodsStatus = "记录缺失，跳过";
    addWarning("免费道具限购记录缺失，跳过该商品");
  } else if (freeGoodsBlocked) {
    freeGoodsStatus = "上次请求待核验";
  } else {
    const beforeTickets = tickets;
    if (!safeSavePending(freeGoodsPendingKey, { goodsId: FREE_GOODS_ID, beforeTickets, at: now() }, "免费道具")) {
      freeGoodsBlocked = true;
      freeGoodsStatus = "未执行（未决记录保存失败）";
    } else {
      try {
        const response = await call("activity_commonbuygoods", { goodsId: FREE_GOODS_ID });
        if (response?.code && response.code !== 0)
          addWarning(`免费道具请求返回 ${response.code}，重新读取限购状态`);
      } catch (error) {
        if (isControlAbort(error)) throw error;
        if (isExplicitServerReject(error, "activity_commonbuygoods")) {
          storage.removeItem(freeGoodsPendingKey);
          addWarning(`免费道具请求被服务器拒绝（${error.code}），其他任务继续`);
        }
      }
      try {
        catalog = await readCatalog();
        freeGoodsRecord = extractFreeGoodsRecord(catalog);
        tickets = await readRoleTickets();
      } catch (error) {
        if (isControlAbort(error)) throw error;
        addWarning(`免费道具独立回读失败：${error.message}`);
      }
      let freeClaimedAfter = null;
      try { freeClaimedAfter = isFreeGoodsClaimed(freeGoodsRecord); }
      catch (error) { addWarning(`免费道具限购状态回读无效：${error.message}`); }
      if (freeClaimedAfter === true) {
        storage.removeItem(freeGoodsPendingKey);
        freeGoodsStatus = "本次已领取";
        log("免费道具：已领取（26121141）");
      } else {
        freeGoodsBlocked = true;
        freeGoodsStatus = "结果待核验";
        addWarning("免费道具领取结果待核验，保留未决记录；其他任务继续");
      }
    }
  }

  // 6. 单项任务领取。700010 是资格未达标，不中断其他任务；超时保留该项未决。
  async function claimMission(missionId, isPeriod) {
    const id = String(missionId);
    if (blockedMissionIds.has(id) || attemptedMissions.has(id))
      return false;
    if (!war.taskClaimedValid) {
      blockedMissionIds.add(id);
      addWarning(`任务 ${missionId} 的领取状态字段不可用，跳过该任务`);
      return false;
    }
    let claimed;
    try { claimed = assertTaskClaimedBool(war, missionId); }
    catch (error) {
      blockedMissionIds.add(id);
      addWarning(`任务 ${missionId} 状态无效，跳过该任务：${error.message}`);
      return false;
    }
    if (claimed) {
      storage.removeItem(isPeriod ? periodTaskPendingKey(missionId) : dailyTaskPendingKey(missionId));
      storage.removeItem(missionProbeKey(missionId, isPeriod));
      return false;
    }

    const progress = war.complete[missionId];
    const probeKey = missionProbeKey(missionId, isPeriod);
    const probe = safePending(probeKey, `任务 ${missionId} 资格探测`);
    if (probe?.__invalid) {
      storage.removeItem(probeKey);
    } else if (probe && probe.day === day && probe.progress === progress && probe.total === lottery.total) {
      return false;
    } else if (probe) {
      storage.removeItem(probeKey);
    }

    attemptedMissions.add(id);
    const key = isPeriod ? periodTaskPendingKey(missionId) : dailyTaskPendingKey(missionId);
    if (!safeSavePending(key, { actId: PASS, missionId, at: now() }, `任务 ${missionId}`)) {
      blockedMissionIds.add(id);
      return false;
    }

    let response;
    try {
      response = await call("activity_warordertaskclaim", { actId: PASS, missionId });
    } catch (error) {
      if (isControlAbort(error)) throw error;
      if (error?.code === 700010 && error.requestCmd === "activity_warordertaskclaim") {
        storage.removeItem(key);
        safeSavePending(probeKey, { day, progress, total: lottery.total, at: now() }, `任务 ${missionId} 资格探测`);
        log(`任务 ${missionId}：服务器确认当前未达领取条件，跳过`);
        return false;
      }
      if (isExplicitServerReject(error, "activity_warordertaskclaim")) {
        storage.removeItem(key);
        blockedMissionIds.add(id);
        addWarning(`任务 ${missionId} 领奖被服务器拒绝（${error.code}），其他任务继续`);
        return false;
      }
    }
    if (response?.code === 700010) {
      storage.removeItem(key);
      safeSavePending(probeKey, { day, progress, total: lottery.total, at: now() }, `任务 ${missionId} 资格探测`);
      log(`任务 ${missionId}：服务器确认当前未达领取条件，跳过`);
      return false;
    }
    if (response?.code && response.code !== 0) {
      storage.removeItem(key);
      blockedMissionIds.add(id);
      addWarning(`任务 ${missionId} 领奖返回 ${response.code}，其他任务继续`);
      return false;
    }

    try {
      await getWar();
    } catch (error) {
      if (isControlAbort(error)) throw error;
      blockedMissionIds.add(id);
      addWarning(`任务 ${missionId} 独立回读失败，保留未决记录：${error.message}`);
      return false;
    }
    if (war.taskClaimed[missionId] === true) {
      storage.removeItem(key);
      storage.removeItem(probeKey);
      tasksClaimedCount++;
      log(`任务 ${missionId}：已领取`);
      return true;
    }

    blockedMissionIds.add(id);
    addWarning(`任务 ${missionId} 领奖结果待核验，保留未决记录；其他任务继续`);
    return false;
  }

  // 7. 竞技场任务先处理。进度已达标只领奖；未达标最多挑战一次。
  async function handleArena() {
    if (arenaBlocked || blockedMissionIds.has(String(ARENA_MISSION)))
      return;
    if (!war.taskClaimedValid) {
      arenaBlocked = true;
      addWarning("竞技场任务领取状态不可用，跳过挑战；其他任务继续");
      return;
    }
    let arenaClaimed;
    try { arenaClaimed = assertTaskClaimedBool(war, ARENA_MISSION); }
    catch (error) {
      arenaBlocked = true;
      addWarning(`竞技场任务状态无效，跳过挑战：${error.message}`);
      return;
    }
    if (arenaClaimed)
      return;
    const arenaProgress = war.complete[ARENA_MISSION];
    if (!nat(arenaProgress)) {
      arenaBlocked = true;
      addWarning("竞技场任务进度未确认，跳过挑战；其他任务继续");
      return;
    }
    if (arenaProgress >= DRAGON_TREASURE_CONFIG.arenaTarget) {
      await claimMission(ARENA_MISSION, false);
      return;
    }
    if (safePending(arenaPendingKey, "竞技场")) {
      arenaBlocked = true;
      return;
    }
    const hour = getGameNow(now()).hour;
    if (hour < 6 || hour >= 22) {
      arenaBlocked = true;
      addWarning("竞技场任务未完成，当前不在北京时间 06:00–22:00 开放时段，跳过挑战");
      return;
    }

    let battleVersion;
    let targetId;
    try {
      const battleResp = await call("fight_startlevel");
      battleVersion = battleResp?.battleData?.version;
      if (!Number.isSafeInteger(battleVersion) || battleVersion <= 0)
        throw new Error("当前账号 battleVersion 未确认");
      await call("arena_startarea");
      const targets = await call("arena_getareatarget", { refresh: false });
      targetId = pickArenaTargetId(targets);
      if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === roleId)
        throw new Error("竞技场对手未确认");
    } catch (error) {
      if (isControlAbort(error)) throw error;
      arenaBlocked = true;
      addWarning(`竞技场准备失败，未发起挑战：${error.message}`);
      return;
    }

    if (!safeSavePending(arenaPendingKey, { targetId, at: now() }, "竞技场")) {
      arenaBlocked = true;
      return;
    }
    try {
      await call("fight_startareaarena", { targetId, battleVersion });
    } catch (error) {
      if (isControlAbort(error)) throw error;
      if (isExplicitServerReject(error, "fight_startareaarena")) {
        storage.removeItem(arenaPendingKey);
        arenaBlocked = true;
        addWarning(`竞技场挑战被服务器拒绝（${error.code}），其他任务继续`);
        return;
      }
    }
    try {
      await getWar();
    } catch (error) {
      if (isControlAbort(error)) throw error;
      arenaBlocked = true;
      addWarning(`竞技场挑战结果回读失败，保留未决记录：${error.message}`);
      return;
    }
    if (nat(war.complete[ARENA_MISSION]) && war.complete[ARENA_MISSION] >= DRAGON_TREASURE_CONFIG.arenaTarget) {
      storage.removeItem(arenaPendingKey);
      arenaExecuted++;
      await claimMission(ARENA_MISSION, false);
    } else {
      arenaBlocked = true;
      addWarning("竞技场挑战结果待核验，保留未决记录且不重复挑战；其他任务继续");
    }
  }

  // 8. 登录任务与已有战令奖励先处理，再进入抽奖。
  const loginProgress = war.complete[DRAGON_TREASURE_CONFIG.loginMissionId];
  if (nat(loginProgress) && loginProgress >= 1)
    await claimMission(DRAGON_TREASURE_CONFIG.loginMissionId, false);
  else if (loginProgress !== undefined)
    addWarning("登录任务进度未达标，跳过该任务");
  await handleArena();

  async function claimPass() {
    if (passBlocked)
      return false;
    try { await getWar(); }
    catch (error) {
      if (isControlAbort(error)) throw error;
      passBlocked = true;
      addWarning(`通行证状态读取失败：${error.message}`);
      return false;
    }
    if (!war.rewardClaimedValid) {
      passBlocked = true;
      addWarning("通行证已领取档位状态缺失或无效，跳过通行证领奖");
      return false;
    }
    if ([war.purchased, war.purchased2, war.purchased3, war.unlockClaimed].some((value) => value !== false && value !== undefined)) {
      addWarning("战令含付费或解锁状态，跳过通行证领奖");
      return false;
    }
    const ids = Object.keys(war.taskClaimed).filter((id) => war.taskClaimed[id] === true).sort();
    if (!ids.length)
      return false;
    const revision = JSON.stringify([day, ids]);
    const previous = storage.getItem(passRevisionKey);
    if (previous === revision || (!tasksClaimedCount && previous === JSON.stringify(ids)))
      return false;

    const beforeRewardClaimed = { ...war.rewardClaimed };
    const keySaved = safeSavePending(passPendingKey, { actId: PASS, revision, beforeRewardClaimed, at: now() }, "通行证");
    if (!keySaved) {
      passBlocked = true;
      return false;
    }
    let response;
    let noReward = false;
    try {
      response = await call("activity_warorderrewardclaim", { actId: PASS });
      if (response?.code === 3500020)
        noReward = true;
      else if (response?.code && response.code !== 0) {
        storage.removeItem(passPendingKey);
        passBlocked = true;
        addWarning(`通行证领奖返回 ${response.code}，其他任务继续`);
        return false;
      }
    } catch (error) {
      if (isControlAbort(error)) throw error;
      if (isExplicitServerReject(error, "activity_warorderrewardclaim")) {
        if (error.code === 3500020) {
          noReward = true;
        } else {
          storage.removeItem(passPendingKey);
          passBlocked = true;
          addWarning(`通行证领奖被服务器拒绝（${error.code}），其他任务继续`);
          return false;
        }
      }
    }

    try { await getWar(); }
    catch (error) {
      if (isControlAbort(error)) throw error;
      passBlocked = true;
      addWarning(`通行证领奖结果回读失败，保留未决记录：${error.message}`);
      return false;
    }
    const increased = passProgress(beforeRewardClaimed, war.rewardClaimed);
    const unchanged = Object.keys(beforeRewardClaimed).length === Object.keys(war.rewardClaimed).length
      && Object.entries(beforeRewardClaimed).every(([id, value]) => war.rewardClaimed[id] === value);
    const hasReward = Array.isArray(response?.reward) && response.reward.length > 0;
    if (increased && !noReward && (hasReward || !response)) {
      passClaimedCount++;
      passRewards.push(hasReward ? summarizeReward(response.reward) : "独立回读确认");
      storage.removeItem(passPendingKey);
      storage.setItem(passRevisionKey, revision);
      return true;
    }
    if (unchanged && (noReward || (Array.isArray(response?.reward) && !hasReward))) {
      storage.removeItem(passPendingKey);
      storage.setItem(passRevisionKey, revision);
      return false;
    }
    passBlocked = true;
    addWarning("通行证领奖结果待核验，保留未决记录；其他任务继续");
    return false;
  }

  await claimPass();

  // 9. 每笔抽奖前落盘；只在当日零抽时使用十连，已有进度才用单抽补足。
  async function drawAvailable() {
    if (!dailyMode || drawBlocked || !drawStateTrusted || !nat(today))
      return;
    if (!nat(tickets)) {
      addWarning("5299库存未知，未执行抽奖");
      return;
    }
    while (true) {
      const size = planNextDraw(today, tickets);
      if (!size)
        return;
      if (drawRequests >= DRAGON_TREASURE_CONFIG.maxDrawRequests) {
        drawBlocked = true;
        addWarning("本轮已达到安全抽奖请求上限，暂停后续抽奖");
        return;
      }
      const key = drawPendingKey(size);
      const pending = {
        size,
        beforeDaily: today,
        beforeTotal: lottery.total,
        beforeFrag: lottery.fragProgress,
        beforeTickets: tickets,
        at: now(),
      };
      if (!safeSavePending(key, pending, "祈愿")) {
        drawBlocked = true;
        return;
      }
      drawRequests++;
      let response;
      try {
        response = await call("activity_lottery", { times: size });
      } catch (error) {
        if (isControlAbort(error)) throw error;
        if (isExplicitServerReject(error, "activity_lottery")) {
          storage.removeItem(key);
          drawBlocked = true;
          addWarning(`祈愿请求被服务器拒绝（${error.code}），本轮不再重试`);
          return;
        }
      }
      try { await refreshDrawState(); }
      catch (error) {
        if (isControlAbort(error)) throw error;
        drawBlocked = true;
        addWarning(`祈愿后独立回读失败，保留未决记录：${error.message}；其他领奖继续`);
        return;
      }
      if (confirmDraw(pending, size, today, lottery, true)) {
        storage.removeItem(key);
        rememberProgress();
        if (size === 1) singleDraws++;
        else tenDraws++;
        log(`祈愿：${size === 1 ? "单抽" : "十连"}，今日 ${today}/${DAILY_TARGET}，累计 ${lottery.total}，余券 ${nat(tickets) ? tickets : "待核验"}`);
      } else {
        drawBlocked = true;
        addWarning(`祈愿（times=${size}）结果待核验，保留未决记录并暂停后续抽奖；其他任务继续`);
        return;
      }
      if (response?.lotteryInfo?.lotteryNum !== undefined
        && response.lotteryInfo.lotteryNum !== 0
        && response.lotteryInfo.lotteryNum !== lottery.total) {
        addWarning("祈愿增量回包与独立累计查询不一致，以独立查询为准");
      }
    }
  }

  // 10. 累计档位逐项处理。已确认的实测领取点包括 10、20、50、60。
  async function claimCumulative() {
    if (!nat(lottery.total) || !lotteryStateTrusted || !lottery.claimedMapValid)
      return;
    for (const [id, threshold] of DRAGON_TREASURE_CONFIG.cumulativeMilestones) {
      const keyId = String(id);
      const probeKey = `${periodKey}:cumulativeProbe:${id}`;
      if (lottery.claimed[id] === true) {
        storage.removeItem(probeKey);
        continue;
      }
      if (lottery.total < threshold || blockedCumulativeIds.has(keyId))
        continue;
      const probe = safePending(probeKey, `累计奖励 ${id} 资格探测`);
      if (probe && !probe.__invalid && probe.total === lottery.total)
        continue;
      if (probe)
        storage.removeItem(probeKey);
      const key = cumulativePendingKey(id);
      if (!safeSavePending(key, { id, totalBefore: lottery.total, at: now() }, `累计奖励 ${id}`)) {
        blockedCumulativeIds.add(keyId);
        continue;
      }
      let response;
      try {
        response = await call("activity_claimlotterycumulative", { id });
      } catch (error) {
        if (isControlAbort(error)) throw error;
        if (error?.code === 700010 && error.requestCmd === "activity_claimlotterycumulative") {
          storage.removeItem(key);
          safeSavePending(probeKey, { total: lottery.total, at: now() }, `累计奖励 ${id} 资格探测`);
          log(`累计奖励 ${id}：服务器确认当前未达领取条件，跳过`);
          continue;
        }
        if (isExplicitServerReject(error, "activity_claimlotterycumulative")) {
          storage.removeItem(key);
          blockedCumulativeIds.add(keyId);
          addWarning(`累计奖励 ${id} 领取被服务器拒绝（${error.code}），其他档位继续`);
          continue;
        }
      }
      try { await getLottery(); }
      catch (error) {
        if (isControlAbort(error)) throw error;
        blockedCumulativeIds.add(keyId);
        addWarning(`累计奖励 ${id} 独立回读失败，保留未决记录：${error.message}`);
        continue;
      }
      if (lottery.claimedMapValid && lottery.claimed[id] === true) {
        storage.removeItem(key);
        storage.removeItem(probeKey);
        cumulativeClaimedCount++;
        log(`累计进度奖励：已领取档位 ${id}（累计 ${lottery.total} 抽）`);
      } else if (response?.code === 700010) {
        storage.removeItem(key);
        safeSavePending(probeKey, { total: lottery.total, at: now() }, `累计奖励 ${id} 资格探测`);
        log(`累计奖励 ${id}：服务器确认当前未达领取条件，跳过`);
      } else {
        blockedCumulativeIds.add(keyId);
        addWarning(`累计奖励 ${id} 结果待核验，保留未决记录；其他档位继续`);
      }
    }
  }

  // 11. 抽奖每日任务、已知周期任务与 147–159 服务器资格探测。
  async function claimReadyMissions() {
    for (const [missionId, target] of DRAGON_TREASURE_CONFIG.verifiedDailyMissions) {
      if (missionId === DRAGON_TREASURE_CONFIG.loginMissionId || missionId === ARENA_MISSION)
        continue;
      if (war.taskClaimed[missionId] === true)
        continue;
      const progress = war.complete[missionId];
      if (!nat(progress)) {
        addWarning(`每日任务 ${missionId} 进度缺失或无效，跳过该任务`);
        continue;
      }
      if (progress >= target)
        await claimMission(missionId, false);
    }

    const knownPeriod = [
      [PERIOD_DRAW_MISSION, DRAGON_TREASURE_CONFIG.periodDrawTarget],
      [PERIOD_20, 20],
    ];
    for (const [missionId, target] of knownPeriod) {
      if (war.taskClaimed[missionId] === true)
        continue;
      const progress = war.complete[missionId];
      if (!nat(progress)) {
        addWarning(`周期任务 ${missionId} 进度缺失或无效，跳过该任务`);
        continue;
      }
      if (progress >= target)
        await claimMission(missionId, true);
    }
  }

  async function claimUnknownPeriodMissions() {
    for (let missionId = DRAGON_TREASURE_CONFIG.unknownPeriodMissionMin;
      missionId <= DRAGON_TREASURE_CONFIG.unknownPeriodMissionMax; missionId++) {
      const progress = war.complete[missionId];
      if (!nat(progress) || progress < DRAGON_TREASURE_CONFIG.unknownPeriodProbeMinProgress)
        continue;
      // 同一轮返券后可能推进到新的累计档；允许重新检查，但同进度由 probe 记录防重。
      attemptedMissions.delete(String(missionId));
      await claimMission(missionId, true);
    }
  }

  // 12. 按“抽奖→进度奖励→任务奖励→通行证→返券再规划”循环，不超过安全请求上限。
  for (let round = 0; round < 4; round++) {
    const beforeToday = today;
    const beforeTickets = tickets;
    await drawAvailable();
    await claimCumulative();
    await claimReadyMissions();
    await claimUnknownPeriodMissions();
    await claimPass();
    try { await refreshDrawState(); }
    catch (error) {
      if (isControlAbort(error)) throw error;
      addWarning(`最终状态回读失败：${error.message}`);
      break;
    }
    if (!dailyMode || drawBlocked || !drawStateTrusted || !nat(today) || !nat(tickets)
      || !planNextDraw(today, tickets))
      break;
    if (today === beforeToday && tickets <= beforeTickets) {
      addWarning("祈愿本轮没有新增进度或可用券，停止继续消费");
      break;
    }
  }

  // 13. 汇总。第七天清券/兑换仍不在本次范围内。
  if (!dailyMode) {
    addWarning("第 7 天清券和兑换暂不执行");
  } else if (!nat(today)) {
    addWarning("今日抽奖进度待核验，未继续消费");
  } else if (today < DAILY_TARGET) {
    const remaining = DAILY_TARGET - today;
    if (today === 0 && nat(tickets) && tickets < 10)
      addWarning(`今日还差 ${remaining} 抽；零抽账号不足 10 张券，不拆成单抽、不强制消费`);
    else if (nat(tickets) && tickets === 0)
      addWarning(`今日还差 ${remaining} 抽，可用 5299 已用完，不购买或补扣其他资源`);
    else if (nat(tickets))
      addWarning(`今日还差 ${remaining} 抽，当前库存不足以完成目标`);
  }
  if (!nat(tickets))
    addWarning("最终 5299 库存未能确认");

  const passRewardText = passRewards.join("、") || "无新增领取";
  log(`累计奖励：本次领取 ${cumulativeClaimedCount} 档（当前累计 ${lottery.total} 抽）`);
  log(`任务：本次领取 ${tasksClaimedCount} 项；竞技场挑战 ${arenaExecuted} 次`);
  log(`通行证：本次领取 ${passClaimedCount} 次（${passRewardText}）`);
  if (warnings.length)
    onStatus("warning", warnings);

  const todayText = nat(today) ? String(today) : "待核验";
  const ticketText = nat(tickets) ? String(tickets) : "待核验";
  return [
    `签到：${signStatus}`,
    `免费道具：${freeGoodsStatus}`,
    `今日祈愿：${nat(initialToday) ? initialToday : "待核验"} → ${todayText}/${DAILY_TARGET}`,
    `累计祈愿：${initialTotal} → ${lottery.total} 抽（单抽 ${singleDraws}、十连 ${tenDraws}，余 5299×${ticketText}）`,
    `累计奖励：+${cumulativeClaimedCount}`,
    `任务：+${tasksClaimedCount}（竞技场 ${arenaExecuted} 次）`,
    `通行证：+${passClaimedCount}（${passRewardText}）`,
    ...warnings,
  ].join("；");
}


// 短期迁移兼容别名，指向唯一执行器
export const runPhoenixPrayer = runDragonTreasure;
