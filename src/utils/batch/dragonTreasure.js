// 机巧化龙 / 巧龙寻宝（2026-12-11 期）。由原凤仪祈愿模块原位迁移改造，不保留旧活动规则。
import { gameDateKey } from "../campReadOnly.js";
import { getGameNow } from "../autoSchedule/activityCycle.js";
import { pickArenaTargetId } from "./connectionManager.js";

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
  unknownPeriodMissionMin: 261211144,
  unknownPeriodMissionMax: 261211159,
  // 同一角色累计 20 时在游戏内手动领取前后独立比对。20 是已确认可领点，不外推最低条件。
  period20MissionId: 261211143,
  cumulative20Ids: Object.freeze([137, 138]),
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
const TIERS_20 = DRAGON_TREASURE_CONFIG.cumulative20Ids;
const ALL_TIERS = Object.freeze([...DRAGON_TREASURE_CONFIG.cumulativeIds, ...TIERS_20]);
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

// 只使用当天已抽数（包含手动抽取）。累计数、累计领奖状态都不能替代它。
export function planNextDraw(todayDraws, tickets) {
  requireState(nat(todayDraws) && nat(tickets), "今日祈愿次数或活动道具数量无效");
  const allowed = Math.min(tickets, Math.max(0, DAILY_TARGET - todayDraws));
  return allowed >= 10 ? 10 : allowed > 0 ? 1 : 0;
}

function readDrawProgress(war, lottery) {
  const counts = DAILY_DRAW_IDS.map((id) => war.complete[id]);
  const today = counts[0];
  requireState(counts.every((n) => nat(n) && n === today), "今日祈愿进度缺失或不一致（103/104/105），停止消费");
  requireState(
    war.complete[PERIOD_DRAW_MISSION] === lottery.total && today <= lottery.total,
    "战令周期任务 142、今日进度与累计 lotteryNum 不一致，停止消费",
  );
  requireState(
    today > 0 || !DAILY_DRAW_IDS.some((id) => assertTaskClaimedBool(war, id)),
    "今日祈愿为零但已有抽奖任务领取记录，停止消费",
  );
  requireState(lottery.total > 0 || (lottery.fragProgress === 0 && !Object.values(lottery.claimed).includes(true)
    && !assertTaskClaimedBool(war, PERIOD_DRAW_MISSION)), "累计祈愿次数为零但有关联进度，停止消费");
  return today;
}

function confirmDraw(pending, size, today, lottery, tickets, sameDay) {
  const legacy = pending.beforeDaily === undefined;
  return pending.size === size && nat(pending.beforeTotal) && nat(pending.beforeTickets)
    && pending.beforeTickets >= size && lottery.total === pending.beforeTotal + size
    && tickets === pending.beforeTickets - size && nat(pending.beforeFrag)
    && lottery.fragProgress === pending.beforeFrag + size
    && (legacy || (nat(pending.beforeDaily) && pending.beforeDaily + size <= DAILY_TARGET
      && (sameDay ? today === pending.beforeDaily + size : today === 0)));
}

function readTickets(role) {
  requireState(isPlainObject(role?.items), "角色背包未确认");
  const entry = role.items[TICKET];
  if (entry === undefined)
    return 0;
  requireState(isPlainObject(entry) && nat(entry.quantity), "活动道具 5299 数量无效");
  return entry.quantity;
}

function parseWarOrder(data, expectedDay) {
  const war = data?.activity?.warOrderActivityInfo?.[PASS];
  requireState(isPlainObject(war), "巧龙寻宝战令状态缺失");
  const complete = war.complete === undefined ? {} : war.complete;
  const taskClaimed = war.taskClaimed === undefined ? {} : war.taskClaimed;
  const rewardClaimed = war.rewardClaimed === undefined ? {} : war.rewardClaimed;
  requireState(
    isPlainObject(complete) && isPlainObject(taskClaimed) && isPlainObject(rewardClaimed),
    "巧龙寻宝战令任务或奖励字段类型错误",
  );
  requireState(nat(war.dailyTime) && war.dailyTime > 0, "战令 dailyTime 无效");
  requireState(Object.values(rewardClaimed).every(nat), "通行证已领档位类型异常");
  for (const id of [...DAILY_DRAW_IDS, PERIOD_DRAW_MISSION, PERIOD_20, ARENA_MISSION, DRAGON_TREASURE_CONFIG.loginMissionId]) {
    requireState(taskClaimed[id] === undefined || typeof taskClaimed[id] === "boolean", `任务 ${id} 的 taskClaimed 类型异常`);
  }
  const serverDay = gameDateKey(war.dailyTime * 1000);
  requireState(serverDay === expectedDay, `战令所属服务器日（${serverDay}）与当前日（${expectedDay}）不一致`);
  return {
    ...war,
    complete,
    taskClaimed,
    rewardClaimed,
  };
}

function parseLotteryInfo(data) {
  const info = data?.lotteryInfo;
  requireState(isPlainObject(info), "祈愿状态查询缺少 lotteryInfo");
  const total = info.lotteryNum === undefined ? 0 : info.lotteryNum;
  requireState(nat(total), "祈愿累计次数 lotteryNum 无效");
  const fragProgress = info.fragProgress === undefined && total === 0 ? 0 : info.fragProgress;
  requireState(nat(fragProgress), "祈愿进度 fragProgress 无效");
  const rawClaimedMap = info.cumulativeClaimedMap === undefined ? {} : info.cumulativeClaimedMap;
  requireState(isPlainObject(rawClaimedMap), "累计奖励状态 cumulativeClaimedMap 类型错误");
  for (const [id, val] of Object.entries(rawClaimedMap)) {
    requireState(typeof val === "boolean", `累计奖励状态字段类型异常（${id}）`);
  }
  return {
    total,
    fragProgress,
    claimed: { ...rawClaimedMap },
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
  const addWarning = (msg) => {
    if (msg && !warnings.includes(msg))
      warnings.push(msg);
  };

  const check = () => {
    requireState(!stopped(), "用户已停止");
    requireState(gameDateKey(now()) === day, "已跨服务器活动日，请重新执行");
  };

  const call = (cmd, body = {}) => {
    check();
    return send(cmd, body);
  };

  // 1. 只读预检：角色身份与 5299 库存
  const roleResp = await call("role_getroleinfo");
  const role = roleResp?.role;
  requireState(nat(role?.roleId) && role.roleId > 0, "角色身份未确认");
  const roleId = role.roleId;
  if (expectedRole !== undefined && expectedRole !== null && expectedRole !== "") {
    requireState(String(roleId) === String(expectedRole), "实服角色与所选账号不匹配");
  }
  let tickets = readTickets(role);

  const readRoleTickets = async () => {
    const fresh = (await call("role_getroleinfo"))?.role;
    requireState(fresh?.roleId === roleId, "回读角色身份不符");
    return readTickets(fresh);
  };

  // 活动专属未决键命名空间（隔离日级与周期级，不沿用旧凤仪键）
  const baseKey = `${DRAGON_TREASURE_CONFIG.storagePrefix}:${roleId}`;
  const dayKey = `${baseKey}:day:${day}`;
  const periodKey = `${baseKey}:period`;
  const signPendingKey = `${dayKey}:sign`;
  const freeGoodsPendingKey = `${dayKey}:freeGoods`;
  const drawPendingKey = (size, date = day) => `${baseKey}:day:${date}:draw:${size}`;
  const arenaPendingKey = `${dayKey}:arena`;
  const dailyTaskPendingKey = (missionId) => `${dayKey}:task:${missionId}`;
  const periodTaskPendingKey = (missionId) => `${periodKey}:task:${missionId}`;
  const cumulativePendingKey = (id) => `${periodKey}:cumulative:${id}`;
  const passPendingKey = `${periodKey}:passReward`;
  const passRevisionKey = `${periodKey}:passRevision`;
  const progressKey = `${periodKey}:drawProgress`;

  // 2. 只读预检：活动目录、战令与祈愿状态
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

  let period20Seen = catalog.warOrderActivityInfo[PASS].taskClaimed?.[PERIOD_20] === true;
  const getWar = async () => {
    const next = parseWarOrder(await call("activity_warorderget", { actId: PASS }), day);
    const claimed = assertTaskClaimedBool(next, PERIOD_20);
    requireState(!period20Seen || claimed, "20 抽周期任务领取记录回退，已停止后续操作");
    period20Seen = claimed;
    return next;
  };
  let lastLottery;
  async function getLottery() {
    const next = parseLotteryInfo(await call("activity_getlotteryinfo", {}));
    if (lastLottery) {
      requireState(
        next.total >= lastLottery.total
        && ALL_TIERS.every((id) => !lastLottery.claimed[id] || next.claimed[id]),
        "累计祈愿或已领档位回读不一致，已停止进一步操作",
      );
    }
    lastLottery = next;
    return next;
  }

  let war = await getWar();
  let lottery = await getLottery();
  let today;
  const initialTotal = lottery.total;
  const dailyMode = day <= DRAGON_TREASURE_CONFIG.lastDailyDay;

  // 记住独立查询已确认的进度。相同服务器日不接受回退，跨日仍检查累计。
  function checkProgress() {
    const current = readDrawProgress(war, lottery);
    requireState(day !== DRAGON_TREASURE_CONFIG.firstDay || current === lottery.total, "活动首日祈愿次数与累计不符，停止消费");
    const last = readPending(storage, progressKey);
    if (last) {
      requireState(
        nat(last.total) && nat(last.today) && last.today <= last.total
        && typeof last.day === "string" && /^\d{6}$/.test(last.day)
        && last.day >= DRAGON_TREASURE_CONFIG.firstDay && last.day <= day
        && (last.day === day
          ? current >= last.today && lottery.total - last.total === current - last.today
          : lottery.total >= last.total + current),
        "本次祈愿进度与已确认的日进度或累计不一致，停止消费",
      );
    }
    today = current;
  }

  function rememberProgress() {
    savePending(storage, progressKey, { day, total: lottery.total, today });
  }

  const refreshDrawState = async () => {
    tickets = await readRoleTickets();
    lottery = await getLottery();
    war = await getWar();
    check();
    checkProgress();
  };

  checkProgress();
  const initialToday = today;
  let signRecord = validateSignRecord(catalog.commonActivityInfo?.[SIGN]?.record);
  let freeGoodsRecord = extractFreeGoodsRecord(catalog);

  log(`开始：活动状态已确认（5299 库存 ${tickets}，今日祈愿 ${today}/${DAILY_TARGET}，累计祈愿 ${lottery.total}）`);

  // 3. 核销已有未决记录（未确认则 fail closed，不新增写请求）
  const pendingSign = readPending(storage, signPendingKey);
  if (pendingSign) {
    requireState(signRecord && isSignedToday(signRecord, day), "上次签到结果待核验，已停止重复请求");
    storage.removeItem(signPendingKey);
  }

  const pendingFreeGoods = readPending(storage, freeGoodsPendingKey);
  if (pendingFreeGoods) {
    requireState(isFreeGoodsClaimed(freeGoodsRecord) === true && nat(pendingFreeGoods.beforeTickets)
      && tickets === pendingFreeGoods.beforeTickets + 1, "上次免费道具领取结果待核验，已停止重复请求");
    storage.removeItem(freeGoodsPendingKey);
  }

  // 本期只有 7 个日键。旧版本的单抽、十连未决也须先核销，不允许换日绕过。
  const unresolved = [];
  for (let date = Number(DRAGON_TREASURE_CONFIG.firstDay); date <= Number(day); date++) {
    for (const size of [1, 10]) {
      const key = drawPendingKey(size, String(date));
      const pending = readPending(storage, key);
      if (pending)
        unresolved.push({ key, pending, size, sameDay: String(date) === day });
    }
  }
  requireState(unresolved.length <= 1, "存在多笔未决祈愿，已停止消费");
  for (const { key, pending, size, sameDay } of unresolved) {
    requireState(
      confirmDraw(pending, size, today, lottery, tickets, sameDay),
      `上次祈愿（times=${size}）结果待核验，已停止消费`,
    );
    rememberProgress();
    storage.removeItem(key);
  }
  if (!unresolved.length)
    rememberProgress();

  for (const id of ALL_TIERS) {
    const cKey = cumulativePendingKey(id);
    if (readPending(storage, cKey)) {
      requireState(lottery.claimed[id] === true, `上次累计奖励 ${id} 结果待核验，已停止重复请求`);
      storage.removeItem(cKey);
    }
  }

  const allKnownMissionIds = [
    PERIOD_DRAW_MISSION,
    PERIOD_20,
    ARENA_MISSION,
    ...DRAGON_TREASURE_CONFIG.verifiedDailyMissions.map(([id]) => id),
  ];
  for (const missionId of allKnownMissionIds) {
    const tKey = missionId === PERIOD_DRAW_MISSION || missionId === PERIOD_20
      ? periodTaskPendingKey(missionId)
      : dailyTaskPendingKey(missionId);
    if (readPending(storage, tKey)) {
      requireState(war.taskClaimed[missionId] === true, `上次任务 ${missionId} 领奖结果待核验，已停止重复请求`);
      storage.removeItem(tKey);
    }
  }

  if (readPending(storage, arenaPendingKey)) {
    requireState(nat(war.complete[ARENA_MISSION]) && war.complete[ARENA_MISSION] >= 1, "上次竞技场挑战结果待核验，已停止重复挑战");
    storage.removeItem(arenaPendingKey);
  }

  const pendingPass = readPending(storage, passPendingKey);
  if (pendingPass) {
    requireState(
      passProgress(pendingPass.beforeRewardClaimed, war.rewardClaimed),
      "上次通行证奖励领取结果待核验，已停止重复请求",
    );
    if (typeof pendingPass.revision === "string") {
      storage.setItem(passRevisionKey, pendingPass.revision);
      requireState(storage.getItem(passRevisionKey) === pendingPass.revision, "通行证领取进度保存失败");
    }
    storage.removeItem(passPendingKey);
  }

  // 4. 每日签到（仅当前服务器日 patchDay=0，禁止历史补签）
  let signStatus = "今日已领取";
  if (!signRecord) {
    signStatus = "状态待核验";
    addWarning("签到记录缺失，已保守跳过签到");
    log("签到：状态待核验（缺少 commonActivityInfo[2612115].record）", "warning");
  } else if (!isSignedToday(signRecord, day)) {
    check();
    savePending(storage, signPendingKey, { activityId: SIGN, patchDay: 0, day, at: now() });
    try {
      await call("activity_claimsignreward", { activityId: SIGN, patchDay: 0 });
    } catch (error) {
      if (isExplicitServerReject(error, "activity_claimsignreward")) {
        storage.removeItem(signPendingKey);
        throw error;
      }
      // 写回包不明，同样只按当日的独立查询确认，绝不补发。
    }
    tickets = await readRoleTickets();
    catalog = await readCatalog();
    signRecord = validateSignRecord(catalog.commonActivityInfo?.[SIGN]?.record);
    freeGoodsRecord = extractFreeGoodsRecord(catalog);
    requireState(isSignedToday(signRecord, day), "签到结果待核验，已保留未决记录");
    storage.removeItem(signPendingKey);
    signStatus = "已领取";
    log("签到：已领取");
  } else {
    log("签到：今日已领取");
  }

  // 5. 免费道具领取（仅限已确认免费商品 26121141）
  let freeGoodsStatus = "已领取";
  const freeClaimedBefore = isFreeGoodsClaimed(freeGoodsRecord);
  if (freeClaimedBefore === null) {
    freeGoodsStatus = "状态待核验";
    addWarning("免费道具 26121141 限购记录缺失，状态待核验，已跳过");
    log("免费道具：状态待核验（未找到限购记录）", "warning");
  } else if (freeClaimedBefore === false) {
    check();
    const beforeTickets = await readRoleTickets();
    check();
    savePending(storage, freeGoodsPendingKey, { goodsId: FREE_GOODS_ID, beforeTickets, at: now() });
    let buyResp;
    try {
      buyResp = await call("activity_commonbuygoods", { goodsId: FREE_GOODS_ID });
    } catch (error) {
      if (isExplicitServerReject(error, "activity_commonbuygoods")) {
        storage.removeItem(freeGoodsPendingKey);
        throw error;
      }
      // 限购记录、背包均确认才算成功。
    }
    catalog = await readCatalog();
    freeGoodsRecord = extractFreeGoodsRecord(catalog);
    tickets = await readRoleTickets();
    const received = buyResp?.reward;
    const matches = received === undefined || (Array.isArray(received) && received.length === 1
      && received[0]?.type === 3 && received[0]?.itemId === TICKET && received[0]?.value === 1);
    requireState(
      matches && isFreeGoodsClaimed(freeGoodsRecord) === true && tickets === beforeTickets + 1,
      "免费道具领取结果待核验，已保留未决记录",
    );
    storage.removeItem(freeGoodsPendingKey);
    freeGoodsStatus = "本次已领取";
    log("免费道具：已领取（26121141）");
  } else {
    log("免费道具：已领取（跳过）");
  }

  // 6. 每笔只使用当前已到账的券，日计数、全期累计、库存必须同步变化。
  let singleDraws = 0;
  let tenDraws = 0;
  let drawRequests = 0;
  let tasksClaimedCount = 0;
  let arenaExecuted = 0;
  let cumulativeClaimedCount = 0;
  let passClaimedCount = 0;
  const passRewards = [];

  async function drawAvailable() {
    if (!dailyMode)
      return;
    while (true) {
      const size = planNextDraw(today, tickets);
      if (!size)
        return;
      check();
      requireState(drawRequests < DRAGON_TREASURE_CONFIG.maxDrawRequests, "本轮已达到安全抽奖请求上限，已停止");
      drawRequests++;
      const key = drawPendingKey(size);
      const pending = {
        size,
        beforeDaily: today,
        beforeTotal: lottery.total,
        beforeFrag: lottery.fragProgress,
        beforeTickets: tickets,
        at: now(),
      };
      savePending(storage, key, pending);
      let reply;
      try {
        reply = await call("activity_lottery", { times: size });
      } catch (error) {
        if (isExplicitServerReject(error, "activity_lottery")) {
          storage.removeItem(key);
          throw error;
        }
        // 超时或断线不得重发，和普通回执走相同的独立确认。
      }
      await refreshDrawState();
      const receipt = reply?.lotteryInfo?.lotteryNum;
      requireState(
        (receipt === undefined || receipt === lottery.total)
        && confirmDraw(pending, size, today, lottery, tickets, true),
        `祈愿（times=${size}）结果待核验，日进度/累计/库存与预期不符，已保留未决记录并停止消费`,
      );
      rememberProgress();
      storage.removeItem(key);
      if (size === 1)
        singleDraws++;
      else tenDraws++;
      log(`祈愿：${size === 1 ? "单抽" : "十连"}，今日 ${today}/${DAILY_TARGET}，累计 ${lottery.total}，余券 ${tickets}`);
    }
  }

  async function claimCumulative() {
    if (lottery.total < DRAGON_TREASURE_CONFIG.verifiedCumulativeThreshold)
      return;
    for (const id of ALL_TIERS) {
      if ((TIERS_20.includes(id) && lottery.total < 20) || lottery.claimed[id] === true)
        continue;
      check();
      const key = cumulativePendingKey(id);
      const totalBefore = lottery.total;
      savePending(storage, key, { id, totalBefore, at: now() });
      try {
        await call("activity_claimlotterycumulative", { id });
      } catch (error) {
        if (isExplicitServerReject(error, "activity_claimlotterycumulative")) {
          storage.removeItem(key);
          throw error;
        }
      }
      // 增量回包可能带 lotteryNum: 0，按本次独立查询确认。
      lottery = await getLottery();
      requireState(
        lottery.total === totalBefore && lottery.claimed[id] === true,
        `累计奖励 ${id} 独立回读未确认，已保留未决记录`,
      );
      storage.removeItem(key);
      cumulativeClaimedCount++;
      log(`累计进度奖励：已领取档位 ${id}（累计 ${lottery.total} 抽）`);
    }
  }

  const attemptedMissions = new Set();
  async function claimMission(missionId, isPeriod) {
    const claimed = assertTaskClaimedBool(war, missionId);
    if (claimed || attemptedMissions.has(missionId))
      return false;
    attemptedMissions.add(missionId);
    check();
    const tKey = isPeriod ? periodTaskPendingKey(missionId) : dailyTaskPendingKey(missionId);
    savePending(storage, tKey, { actId: PASS, missionId, at: now() });
    try {
      const resp = await call("activity_warordertaskclaim", { actId: PASS, missionId });
      const ok = resp?.activity?.warOrderActivityInfo?.[PASS]?.taskClaimed?.[missionId] === true;
      requireState(ok, `任务 ${missionId} 回包缺少 taskClaimed 确认`);
    } catch (error) {
      if (error?.code === 700010 && error.requestCmd === "activity_warordertaskclaim") {
        storage.removeItem(tKey);
        addWarning(`任务 ${missionId} 服务器返回未达标（700010），已跳过`);
        return false;
      }
      if (isExplicitServerReject(error, "activity_warordertaskclaim")) {
        storage.removeItem(tKey);
        throw error;
      }
      war = await getWar();
      if (war.taskClaimed[missionId] === true) {
        storage.removeItem(tKey);
        tasksClaimedCount++;
        return true;
      }
      throw new Error(`任务 ${missionId} 领奖结果待核验，已保留未决记录：${error.message}`);
    }
    war = await getWar();
    requireState(war.taskClaimed[missionId] === true, `任务 ${missionId} 独立回读未确认`);
    storage.removeItem(tKey);
    tasksClaimedCount++;
    return true;
  }

  async function claimReadyMissions() {
    const periodProgress = war.complete[PERIOD_DRAW_MISSION];
    requireState(nat(periodProgress), "周期祈愿进度无效");
    if (periodProgress >= DRAGON_TREASURE_CONFIG.periodDrawTarget)
      await claimMission(PERIOD_DRAW_MISSION, true);
    if (lottery.total >= 20 && !assertTaskClaimedBool(war, PERIOD_20)) {
      if (war.complete[PERIOD_DRAW_MISSION] === lottery.total && war.complete[PERIOD_20] === lottery.total) {
        if (await claimMission(PERIOD_20, true))
          log(`周期任务：累计 20 抽已领取（${PERIOD_20}）`);
      } else {
        addWarning(`周期任务 ${PERIOD_20} 与累计抽数不一致，跳过 20 抽奖励`);
      }
    }
    // 盐场与未证实的更高档仍不发送。
    for (const [missionId, target] of DRAGON_TREASURE_CONFIG.verifiedDailyMissions) {
      const prog = war.complete[missionId];
      if (prog === undefined)
        continue;
      requireState(nat(prog), `每日任务 ${missionId} 进度无效`);
      if (prog >= target)
        await claimMission(missionId, false);
    }
  }

  async function handleArena() {
    // 竞技场任务 261211102：已领取或已完成时零挑战；未完成时仅挑战一次
    const arenaClaimed = assertTaskClaimedBool(war, ARENA_MISSION);
    if (!arenaClaimed) {
      const arenaProg = war.complete[ARENA_MISSION];
      if (!nat(arenaProg)) {
        addWarning("竞技场任务 261211102 进度未确认，已跳过挑战");
        return;
      }
      if (arenaProg < DRAGON_TREASURE_CONFIG.arenaTarget) {
        const hour = getGameNow(now()).hour;
        if (hour < 6 || hour >= 22) {
          addWarning("竞技场任务未完成，当前不在北京时间 06:00–22:00 开放时段");
          return;
        }
        const battleResp = await call("fight_startlevel");
        const battleVersion = battleResp?.battleData?.version;
        requireState(
          Number.isSafeInteger(battleVersion) && battleVersion > 0,
          "当前账号 battleVersion 未确认，未发起竞技场挑战",
        );
        await call("arena_startarea");
        const targets = await call("arena_getareatarget", { refresh: false });
        const targetId = pickArenaTargetId(targets);
        requireState(
          Number.isSafeInteger(targetId) && targetId > 0 && targetId !== roleId,
          "竞技场对手未确认，未发起挑战",
        );

        // 挑战前再次确认进度，避免多端并发重复挑战
        war = await getWar();
        const latestArenaProg = war.complete[ARENA_MISSION];
        requireState(nat(latestArenaProg), "竞技场任务进度复查异常，未发起挑战");
        if (!assertTaskClaimedBool(war, ARENA_MISSION) && latestArenaProg < DRAGON_TREASURE_CONFIG.arenaTarget) {
          check();
          savePending(storage, arenaPendingKey, { targetId, at: now() });
          try {
            await call("fight_startareaarena", { targetId, battleVersion });
            arenaExecuted = 1;
          } catch (error) {
            if (isExplicitServerReject(error, "fight_startareaarena")) {
              storage.removeItem(arenaPendingKey);
              throw error;
            }
            war = await getWar();
            if (nat(war.complete[ARENA_MISSION]) && war.complete[ARENA_MISSION] >= DRAGON_TREASURE_CONFIG.arenaTarget) {
              storage.removeItem(arenaPendingKey);
              arenaExecuted = 1;
            } else {
              throw new Error(`竞技场挑战结果待核验，已保留未决记录且不重复挑战：${error.message}`);
            }
          }
          war = await getWar();
          requireState(
            nat(war.complete[ARENA_MISSION]) && war.complete[ARENA_MISSION] >= DRAGON_TREASURE_CONFIG.arenaTarget,
            "竞技场挑战后回读进度仍未达标，保留未决并停止领取",
          );
          storage.removeItem(arenaPendingKey);
        }
      }

      if (!assertTaskClaimedBool(war, ARENA_MISSION) && nat(war.complete[ARENA_MISSION]) && war.complete[ARENA_MISSION] >= DRAGON_TREASURE_CONFIG.arenaTarget) {
        await claimMission(ARENA_MISSION, false);
      }
    }
  }

  async function claimPass() {
    war = await getWar();
    if ([war.purchased, war.purchased2, war.purchased3, war.unlockClaimed].some((v) => v !== false && v !== undefined)) {
      addWarning("战令含付费或解锁状态，跳过通行证领奖");
      return;
    }
    const ids = Object.keys(war.taskClaimed).filter((k) => war.taskClaimed[k] === true).sort();
    const revision = JSON.stringify([day, ids]);
    const previous = storage.getItem(passRevisionKey);
    // 同样的五项每日任务跨日可再次产出奖励。旧版无日期，只在未新领任务时沿用。
    if (!ids.length || previous === revision || (!tasksClaimedCount && previous === JSON.stringify(ids)))
      return;
    check();
    const beforeRewardClaimed = { ...war.rewardClaimed };
    savePending(storage, passPendingKey, { actId: PASS, revision, beforeRewardClaimed, at: now() });
    let response;
    let noReward = false;
    try {
      response = await call("activity_warorderrewardclaim", { actId: PASS });
    } catch (error) {
      if (isExplicitServerReject(error, "activity_warorderrewardclaim")) {
        if (error.code !== 3500020) {
          storage.removeItem(passPendingKey);
          throw error;
        }
        noReward = true;
      }
    }
    war = await getWar();
    const increased = passProgress(beforeRewardClaimed, war.rewardClaimed);
    const unchanged = Object.keys(beforeRewardClaimed).length === Object.keys(war.rewardClaimed).length
      && Object.entries(beforeRewardClaimed).every(([id, value]) => war.rewardClaimed[id] === value);
    const hasReward = Array.isArray(response?.reward) && response.reward.length > 0;
    if (increased && !noReward && (hasReward || !response)) {
      passClaimedCount++;
      passRewards.push(hasReward ? summarizeReward(response.reward) : "独立回读确认");
    } else if (!(unchanged && (noReward || (Array.isArray(response?.reward) && !hasReward)))) {
      throw new Error("通行证奖励回包与独立回读不一致或结果待核验，已保留未决记录");
    }
    storage.setItem(passRevisionKey, revision);
    requireState(storage.getItem(passRevisionKey) === revision, "通行证领取进度保存失败");
    storage.removeItem(passPendingKey);
  }

  // 7. 券不足时，先领取已达标的奖励。第 2 天签到不一定给券。
  await refreshDrawState();
  rememberProgress();
  let checkedArena = false;
  if (dailyMode && today + tickets < DAILY_TARGET) {
    await claimCumulative();
    await claimReadyMissions();
    if (nat(war.complete[ARENA_MISSION]) && war.complete[ARENA_MISSION] >= DRAGON_TREASURE_CONFIG.arenaTarget) {
      await handleArena();
      checkedArena = true;
    }
    await claimPass();
    await refreshDrawState();
    rememberProgress();
  }

  // 8. 新到账的返券只补当日差额。没有新的可用额度或无进展立即结束。
  do {
    const before = today;
    const availableBefore = tickets;
    await drawAvailable();
    await claimCumulative();
    await claimReadyMissions();
    if (!checkedArena) {
      await handleArena();
      checkedArena = true;
    }
    await claimPass();
    await refreshDrawState();
    rememberProgress();
    if (!dailyMode || !planNextDraw(today, tickets))
      break;
    requireState(today > before || tickets > availableBefore, "本轮祈愿未推进，停止消费");
  } while (drawRequests < DRAGON_TREASURE_CONFIG.maxDrawRequests);

  // 9. 使用最终独立回读的余额，不能把领通行证前的余券再写进警告。
  const unknownReady = [];
  for (let id = DRAGON_TREASURE_CONFIG.unknownPeriodMissionMin; id <= DRAGON_TREASURE_CONFIG.unknownPeriodMissionMax; id++) {
    const prog = war.complete[id];
    if (nat(prog) && prog > 0 && war.taskClaimed[id] !== true)
      unknownReady.push(id);
  }
  if (unknownReady.length) {
    const first = unknownReady[0];
    const last = unknownReady[unknownReady.length - 1];
    const ids = unknownReady.length === 1 ? first : last - first + 1 === unknownReady.length ? `${first}–${last}` : unknownReady.join("、");
    addWarning(`周期任务 ${ids} 阈值待核验，已保守跳过`);
  }
  if (!dailyMode)
    addWarning("第 7 天清券和兑换尚未开放，未自动抽奖或兑换");
  else if (today < DAILY_TARGET)
    addWarning(`今日还差 ${DAILY_TARGET - today} 抽，可用券不足，不购买或补扣其他资源`);

  const passRewardText = passRewards.join("、") || "无新增领取";
  log(`累计奖励：本次领取 ${cumulativeClaimedCount} 档（当前累计 ${lottery.total} 抽）`);
  log(`任务：本次领取 ${tasksClaimedCount} 项；竞技场挑战 ${arenaExecuted} 次`);
  log(`通行证：本次领取 ${passClaimedCount} 次（${passRewardText}）`);

  if (warnings.length > 0) {
    onStatus("warning", warnings);
  }

  const summary = [
    `签到：${signStatus}`,
    `免费道具：${freeGoodsStatus}`,
    `今日祈愿：${initialToday} → ${today}/${DAILY_TARGET}`,
    `累计祈愿：${initialTotal} → ${lottery.total} 抽（单抽 ${singleDraws}、十连 ${tenDraws}，余 5299×${tickets}）`,
    `累计奖励：+${cumulativeClaimedCount}`,
    `任务：+${tasksClaimedCount}（竞技场 ${arenaExecuted} 次）`,
    `通行证：+${passClaimedCount}（${passRewardText}）`,
    ...warnings,
  ].join("；");

  return summary;
}

// 短期迁移兼容别名，指向唯一执行器
export const runPhoenixPrayer = runDragonTreasure;
