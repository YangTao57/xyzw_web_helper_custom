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
  // 261211101 为登录（1次），261211103/104/105 在11抽实测中已验证可领取，低于11抽的精确门槛待核验
  verifiedDailyMissions: Object.freeze([
    [261211101, 1],
    [261211103, 11],
    [261211104, 11],
    [261211105, 11],
  ]),
  unknownPeriodMissionMin: 261211143,
  unknownPeriodMissionMax: 261211159,
  // 135/136 在累计11抽时已实测领取成功；低于11抽的精确解锁门槛待核验
  cumulativeIds: Object.freeze([135, 136]),
  verifiedCumulativeThreshold: 11,
  verifiedDrawCap: 11,
  maxDrawRequests: 20,
  storagePrefix: "xyzw_dragon_treasure_2612111",
});

const PASS = DRAGON_TREASURE_CONFIG.passActId;
const SIGN = DRAGON_TREASURE_CONFIG.signActId;
const FREE_GOODS_ACT = DRAGON_TREASURE_CONFIG.freeGoodsActId;
const FREE_GOODS_ID = DRAGON_TREASURE_CONFIG.freeGoodsId;
const TICKET = DRAGON_TREASURE_CONFIG.ticketItemId;
const PERIOD_DRAW_MISSION = DRAGON_TREASURE_CONFIG.periodDrawMissionId;
const ARENA_MISSION = DRAGON_TREASURE_CONFIG.arenaMissionId;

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

/**
 * 根据服务器当前累计祈愿数与 5299 道具库存规划下一笔抽奖次数（仅返回 0 / 1 / 10）。
 * - 严格限制在已核验样本目标（11 抽）以内；超过 11 抽时保守停止，不盲目清空背包。
 * - 0 抽且库存 >= 11 时，先单抽 1 次再十连 1 次（与实测流程一致：1 + 10 = 11）。
 * - 0 抽且恰好 10 张时，直接十连 1 次达到周期任务 261211142（10 抽）。
 * - 1 抽且库存 >= 10 时，十连 1 次达到 11 抽。
 * - 其余未达 10 抽或未达 11 抽（且 135/136 未领完）时使用单抽，避免越过已核验上限。
 */
export function planNextDraw(lotteryTotal, tickets, claimed = {}) {
  requireState(nat(lotteryTotal) && nat(tickets), "累计祈愿次数或活动道具数量无效");
  requireState(isPlainObject(claimed), "累计奖励状态无效");
  if (tickets === 0)
    return 0;

  const bothMilestonesClaimed = claimed[135] === true && claimed[136] === true;
  const target = bothMilestonesClaimed
    ? DRAGON_TREASURE_CONFIG.periodDrawTarget
    : DRAGON_TREASURE_CONFIG.verifiedDrawCap;

  if (lotteryTotal >= target)
    return 0;
  if (lotteryTotal === 0 && tickets >= 11 && target >= 11)
    return 1;
  if (lotteryTotal === 0 && tickets === 10)
    return 10;
  if (lotteryTotal === 1 && tickets >= 10 && target >= 11)
    return 10;
  return 1;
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
  const fragProgress = info.fragProgress === undefined ? total : info.fragProgress;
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
  if (isPlainObject(common[FREE_GOODS_ACT]?.record)) {
    return common[FREE_GOODS_ACT].record;
  }
  for (const info of Object.values(common)) {
    if (isPlainObject(info?.record) && Object.hasOwn(info.record, FREE_GOODS_ID)) {
      return info.record;
    }
  }
  return null;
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
  const drawPendingKey = (size) => `${dayKey}:draw:${size}`;
  const arenaPendingKey = `${dayKey}:arena`;
  const dailyTaskPendingKey = (missionId) => `${dayKey}:task:${missionId}`;
  const periodTaskPendingKey = (missionId) => `${periodKey}:task:${missionId}`;
  const cumulativePendingKey = (id) => `${periodKey}:cumulative:${id}`;
  const passPendingKey = `${periodKey}:passReward`;
  const passRevisionKey = `${periodKey}:passRevision`;

  // 2. 只读预检：活动目录、战令与祈愿状态
  const readCatalog = async () => {
    const catalog = (await call("activity_get"))?.activity;
    requireState(isPlainObject(catalog?.warOrderActivityInfo), "活动目录缺失");
    return catalog;
  };
  let catalog = await readCatalog();
  if (!Object.hasOwn(catalog.warOrderActivityInfo, PASS)) {
    onStatus("skipped");
    log("活动未开放，已跳过");
    return "巧龙寻宝当前未开放，跳过";
  }

  const getWar = async () => parseWarOrder(await call("activity_warorderget", { actId: PASS }), day);
  const getLottery = async () => parseLotteryInfo(await call("activity_getlotteryinfo", {}));

  let war = await getWar();
  let lottery = await getLottery();
  let signRecord = validateSignRecord(catalog.commonActivityInfo?.[SIGN]?.record);
  let freeGoodsRecord = extractFreeGoodsRecord(catalog);

  log(`开始：活动状态已确认（5299 库存 ${tickets}，累计祈愿 ${lottery.total}）`);

  // 3. 核销已有未决记录（未确认则 fail closed，不新增写请求）
  const pendingSign = readPending(storage, signPendingKey);
  if (pendingSign) {
    requireState(signRecord && isSignedToday(signRecord, day), "上次签到结果待核验，已停止重复请求");
    storage.removeItem(signPendingKey);
  }

  const pendingFreeGoods = readPending(storage, freeGoodsPendingKey);
  if (pendingFreeGoods) {
    requireState(isFreeGoodsClaimed(freeGoodsRecord) === true, "上次免费道具领取结果待核验，已停止重复请求");
    storage.removeItem(freeGoodsPendingKey);
  }

  for (const size of [1, 10]) {
    const pKey = drawPendingKey(size);
    const pendingDraw = readPending(storage, pKey);
    if (pendingDraw) {
      requireState(
        nat(pendingDraw.beforeTotal)
        && pendingDraw.size === size
        && lottery.total >= pendingDraw.beforeTotal + size
        && (!nat(pendingDraw.beforeFrag) || lottery.fragProgress >= pendingDraw.beforeFrag + size),
        `上次祈愿（times=${size}）结果待核验，已停止消费`,
      );
      storage.removeItem(pKey);
    }
  }

  for (const id of DRAGON_TREASURE_CONFIG.cumulativeIds) {
    const cKey = cumulativePendingKey(id);
    if (readPending(storage, cKey)) {
      requireState(lottery.claimed[id] === true, `上次累计奖励 ${id} 结果待核验，已停止重复请求`);
      storage.removeItem(cKey);
    }
  }

  const allKnownMissionIds = [
    PERIOD_DRAW_MISSION,
    ARENA_MISSION,
    ...DRAGON_TREASURE_CONFIG.verifiedDailyMissions.map(([id]) => id),
  ];
  for (const missionId of allKnownMissionIds) {
    const tKey = missionId === PERIOD_DRAW_MISSION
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
    let signedOk = false;
    try {
      const signResp = await call("activity_claimsignreward", { activityId: SIGN, patchDay: 0 });
      const updatedRecord = validateSignRecord(signResp?.activity?.commonActivityInfo?.[SIGN]?.record);
      if (updatedRecord && isSignedToday(updatedRecord, day)) {
        signRecord = updatedRecord;
        signedOk = true;
      } else {
        throw new Error("签到回包缺少当日记录");
      }
    } catch (error) {
      if (isExplicitServerReject(error, "activity_claimsignreward")) {
        storage.removeItem(signPendingKey);
        throw error;
      }
      await readRoleTickets();
      catalog = await readCatalog();
      signRecord = validateSignRecord(catalog.commonActivityInfo?.[SIGN]?.record);
      if (signRecord && isSignedToday(signRecord, day)) {
        signedOk = true;
      } else {
        throw new Error(`签到结果待核验，已保留未决记录：${error.message}`);
      }
    }
    if (signedOk) {
      storage.removeItem(signPendingKey);
      signStatus = "已领取";
      log("签到：已领取");
    }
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
    savePending(storage, freeGoodsPendingKey, { goodsId: FREE_GOODS_ID, beforeTickets, at: now() });
    let claimedFree = false;
    try {
      const buyResp = await call("activity_commonbuygoods", { goodsId: FREE_GOODS_ID });
      const hasTicketReward = Array.isArray(buyResp?.reward)
        && buyResp.reward.some((item) => item?.itemId === TICKET && nat(item?.value) && item.value > 0);
      requireState(hasTicketReward, "免费道具回包缺少 5299 奖励");
      claimedFree = true;
    } catch (error) {
      if (isExplicitServerReject(error, "activity_commonbuygoods")) {
        storage.removeItem(freeGoodsPendingKey);
        throw error;
      }
      await readRoleTickets();
      catalog = await readCatalog();
      freeGoodsRecord = extractFreeGoodsRecord(catalog);
      if (isFreeGoodsClaimed(freeGoodsRecord) === true) {
        claimedFree = true;
      } else {
        throw new Error(`免费道具领取结果待核验，已保留未决记录：${error.message}`);
      }
    }
    if (claimedFree) {
      storage.removeItem(freeGoodsPendingKey);
      freeGoodsStatus = "本次已领取";
      log("免费道具：已领取（26121141）");
    }
  } else {
    log("免费道具：已领取（跳过）");
  }

  // 6. 重新读取 5299 库存与祈愿状态，执行规划抽奖
  tickets = await readRoleTickets();
  lottery = await getLottery();
  const initialTotal = lottery.total;
  let singleDraws = 0;
  let tenDraws = 0;
  let drawRequests = 0;

  while (true) {
    const size = planNextDraw(lottery.total, tickets, lottery.claimed);
    if (!size)
      break;
    check();
    requireState(drawRequests < DRAGON_TREASURE_CONFIG.maxDrawRequests, "本轮已达到安全抽奖请求上限，已停止");
    drawRequests++;

    const pKey = drawPendingKey(size);
    const beforeTotal = lottery.total;
    const beforeFrag = lottery.fragProgress;
    const beforeTickets = tickets;
    savePending(storage, pKey, { size, beforeTotal, beforeFrag, beforeTickets, at: now() });

    let reply;
    try {
      reply = await call("activity_lottery", { times: size });
    } catch (error) {
      if (isExplicitServerReject(error, "activity_lottery")) {
        storage.removeItem(pKey);
        throw error;
      }
      // 超时/断线：双重回读库存与 activity_getlotteryinfo，未确认前绝不重发
      const afterTickets = await readRoleTickets();
      const afterLottery = await getLottery();
      if (afterLottery.total >= beforeTotal + size && afterLottery.fragProgress >= beforeFrag + size) {
        tickets = afterTickets;
        lottery = afterLottery;
        storage.removeItem(pKey);
        if (size === 1)
          singleDraws++;
        else tenDraws++;
        log(`祈愿：${size === 1 ? "单抽" : "十连"}回读已确认，累计 ${lottery.total}`);
        continue;
      }
      throw new Error(`祈愿（times=${size}）结果待核验，已保留未决记录并停止消费：${error.message}`);
    }

    if (reply?.lotteryInfo?.lotteryNum !== undefined) {
      requireState(
        reply.lotteryInfo.lotteryNum === beforeTotal + size,
        `祈愿回包累计次数异常（预期 ${beforeTotal + size}，实际 ${reply.lotteryInfo.lotteryNum}）`,
      );
    }

    // 抽奖后独立回读背包与祈愿状态
    tickets = await readRoleTickets();
    lottery = await getLottery();
    requireState(
      lottery.total >= beforeTotal + size && lottery.fragProgress >= beforeFrag + size,
      `祈愿后回读进度未落账（预期 >= ${beforeTotal + size}，实际 ${lottery.total}）`,
    );
    storage.removeItem(pKey);
    if (size === 1)
      singleDraws++;
    else tenDraws++;
    log(`祈愿：${size === 1 ? "单抽 x1" : "十连 x1"}，累计 ${lottery.total}`);
  }

  if (tickets > 0 && lottery.total >= DRAGON_TREASURE_CONFIG.verifiedDrawCap) {
    addWarning(`已达已核验祈愿目标（${lottery.total}抽），剩余 5299 道具 ${tickets} 个未继续消费（50进度及高档阈值待核验）`);
  } else if (tickets > 0 && lottery.total >= DRAGON_TREASURE_CONFIG.periodDrawTarget && lottery.claimed[135] && lottery.claimed[136]) {
    addWarning(`已完成周期祈愿目标（${lottery.total}抽），剩余 5299 道具 ${tickets} 个未继续消费`);
  }

  // 7. 重新读取 activity_getlotteryinfo，领取已达成且未领取的累计奖励 135 / 136
  lottery = await getLottery();
  let cumulativeClaimedCount = 0;
  let cumulativeSkippedCount = 0;
  for (const id of DRAGON_TREASURE_CONFIG.cumulativeIds) {
    if (lottery.claimed[id] === true)
      continue;
    if (lottery.total < DRAGON_TREASURE_CONFIG.verifiedCumulativeThreshold) {
      cumulativeSkippedCount++;
      addWarning(`累计奖励 ${id} 在低于 ${DRAGON_TREASURE_CONFIG.verifiedCumulativeThreshold} 抽时的精确解锁阈值待核验，已跳过`);
      continue;
    }
    check();
    const cKey = cumulativePendingKey(id);
    savePending(storage, cKey, { id, totalBefore: lottery.total, at: now() });
    try {
      const cumResp = await call("activity_claimlotterycumulative", { id });
      requireState(
        cumResp?.lotteryInfo?.cumulativeClaimedMap?.[id] === true,
        `累计奖励 ${id} 回包缺少已领取标记`,
      );
    } catch (error) {
      if (isExplicitServerReject(error, "activity_claimlotterycumulative")) {
        storage.removeItem(cKey);
        throw error;
      }
      // 必须以独立 activity_getlotteryinfo 回读为准，不能把回包中 lotteryNum: 0 当作总数重置
      lottery = await getLottery();
      if (lottery.claimed[id] === true) {
        storage.removeItem(cKey);
        cumulativeClaimedCount++;
        continue;
      }
      throw new Error(`累计奖励 ${id} 领取结果待核验，已保留未决记录：${error.message}`);
    }
    // 独立回读 activity_getlotteryinfo，保留真实累计次数（忽略增量回包里的 lotteryNum: 0）
    lottery = await getLottery();
    requireState(lottery.claimed[id] === true, `累计奖励 ${id} 独立回读未确认`);
    storage.removeItem(cKey);
    cumulativeClaimedCount++;
  }
  log(`累计奖励：本次领取 ${cumulativeClaimedCount} 档，已跳过 ${cumulativeSkippedCount} 档（当前累计 ${lottery.total} 抽）`);

  // 8. 读取战令状态并领取周期任务 261211142 + 已核实每日任务
  war = await getWar();
  let tasksClaimedCount = 0;
  let arenaExecuted = 0;

  async function claimMission(missionId, isPeriod) {
    const claimed = assertTaskClaimedBool(war, missionId);
    if (claimed)
      return false;
    check();
    const tKey = isPeriod ? periodTaskPendingKey(missionId) : dailyTaskPendingKey(missionId);
    savePending(storage, tKey, { actId: PASS, missionId, at: now() });
    try {
      const resp = await call("activity_warordertaskclaim", { actId: PASS, missionId });
      const ok = resp?.activity?.warOrderActivityInfo?.[PASS]?.taskClaimed?.[missionId] === true;
      requireState(ok, `任务 ${missionId} 回包缺少 taskClaimed 确认`);
    } catch (error) {
      if (error?.code === 700010 && (!error.requestCmd || error.requestCmd === "activity_warordertaskclaim")) {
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

  // 8.1 周期任务 261211142（巧龙寻宝抽奖 10 次），按实测顺序先于每日任务领取
  const periodProgress = war.complete[PERIOD_DRAW_MISSION];
  if (periodProgress !== undefined) {
    requireState(nat(periodProgress), `周期任务 ${PERIOD_DRAW_MISSION} 进度无效`);
    if (periodProgress >= DRAGON_TREASURE_CONFIG.periodDrawTarget && !assertTaskClaimedBool(war, PERIOD_DRAW_MISSION)) {
      await claimMission(PERIOD_DRAW_MISSION, true);
    }
  }

  // 8.2 未知周期任务 261211143-261211159 保守跳过，绝不仅因 complete > 0 领取
  const unknownReady = [];
  for (let id = DRAGON_TREASURE_CONFIG.unknownPeriodMissionMin; id <= DRAGON_TREASURE_CONFIG.unknownPeriodMissionMax; id++) {
    const prog = war.complete[id];
    if (nat(prog) && prog > 0 && war.taskClaimed[id] !== true) {
      unknownReady.push(id);
    }
  }
  if (unknownReady.length > 0) {
    addWarning(`周期任务 ${unknownReady[0]}–${unknownReady[unknownReady.length - 1]} 阈值待核验，已保守跳过`);
  }

  // 8.3 已核实每日任务（261211101、103、104、105）；不处理盐场 261211141
  for (const [missionId, target] of DRAGON_TREASURE_CONFIG.verifiedDailyMissions) {
    const prog = war.complete[missionId];
    if (prog === undefined)
      continue;
    requireState(nat(prog), `每日任务 ${missionId} 进度无效`);
    if (assertTaskClaimedBool(war, missionId))
      continue;
    if (prog >= target) {
      await claimMission(missionId, false);
    } else if (prog > 0 && missionId >= 261211103 && missionId <= 261211105) {
      addWarning(`每日任务 ${missionId} 当前进度 ${prog}，低于实测样本值 ${target} 的精确阈值待核验，已跳过`);
    }
  }

  // 9. 竞技场任务 261211102：已领取或已完成时零挑战；未完成时仅挑战一次
  const arenaClaimed = assertTaskClaimedBool(war, ARENA_MISSION);
  if (!arenaClaimed) {
    const arenaProg = war.complete[ARENA_MISSION] === undefined ? 0 : war.complete[ARENA_MISSION];
    requireState(nat(arenaProg), "竞技场任务 261211102 进度无效");
    if (arenaProg < DRAGON_TREASURE_CONFIG.arenaTarget) {
      const hour = getGameNow(now()).hour;
      requireState(hour >= 6 && hour < 22, "竞技场任务未完成，当前不在北京时间 06:00–22:00 开放时段");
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
      const latestArenaProg = war.complete[ARENA_MISSION] === undefined ? 0 : war.complete[ARENA_MISSION];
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

    if (!assertTaskClaimedBool(war, ARENA_MISSION) && war.complete[ARENA_MISSION] >= DRAGON_TREASURE_CONFIG.arenaTarget) {
      await claimMission(ARENA_MISSION, false);
    }
  }
  log(`任务：本次领取 ${tasksClaimedCount} 项；竞技场挑战 ${arenaExecuted} 次`);

  // 10. 通行证免费奖励领取（严禁付费解锁，领取前后比对 rewardClaimed）
  war = await getWar();
  const claimedTaskIds = Object.keys(war.taskClaimed).filter((k) => war.taskClaimed[k] === true).sort();
  const revision = JSON.stringify(claimedTaskIds);
  let passClaimedCount = 0;
  let passRewardText = "无新增领取";

  if (claimedTaskIds.length > 0 && storage.getItem(passRevisionKey) !== revision) {
    check();
    const beforeRewardClaimed = { ...war.rewardClaimed };
    savePending(storage, passPendingKey, { actId: PASS, revision, beforeRewardClaimed, at: now() });
    let passResp = null;
    let noRewardError = false;

    try {
      passResp = await call("activity_warorderrewardclaim", { actId: PASS });
    } catch (error) {
      if (error?.code === 3500020 && (!error.requestCmd || error.requestCmd === "activity_warorderrewardclaim")) {
        // 只有在独立回读确认确实无新增奖励时才按正常跳过处理
        const afterWar = await getWar();
        war = afterWar;
        if (!passProgress(beforeRewardClaimed, afterWar.rewardClaimed)) {
          storage.removeItem(passPendingKey);
          storage.setItem(passRevisionKey, revision);
          noRewardError = true;
        } else {
          storage.removeItem(passPendingKey);
          storage.setItem(passRevisionKey, revision);
          passClaimedCount = 1;
          noRewardError = true;
        }
      } else if (isExplicitServerReject(error, "activity_warorderrewardclaim")) {
        storage.removeItem(passPendingKey);
        throw error;
      } else {
        const afterWar = await getWar();
        war = afterWar;
        if (passProgress(beforeRewardClaimed, afterWar.rewardClaimed)) {
          storage.removeItem(passPendingKey);
          storage.setItem(passRevisionKey, revision);
          passClaimedCount = 1;
          passRewardText = "回读确认已领取";
          noRewardError = true;
        } else {
          throw new Error(`通行证奖励领取结果待核验，已保留未决记录：${error.message}`);
        }
      }
    }

    if (!noRewardError) {
      const afterWar = await getWar();
      war = afterWar;
      const hasReward = Array.isArray(passResp?.reward) && passResp.reward.length > 0;
      const progressed = passProgress(beforeRewardClaimed, afterWar.rewardClaimed);
      if (hasReward && progressed) {
        storage.removeItem(passPendingKey);
        storage.setItem(passRevisionKey, revision);
        passClaimedCount = 1;
        passRewardText = summarizeReward(passResp.reward);
      } else if (!hasReward && !progressed) {
        storage.removeItem(passPendingKey);
        storage.setItem(passRevisionKey, revision);
        passRewardText = "无新增可领奖励";
      } else {
        // 回包与独立回读不一致：保留警告，不标记为成功
        storage.removeItem(passPendingKey);
        addWarning("通行证奖励回包与 rewardClaimed 回读不一致，状态待核验");
        passRewardText = "回包与回读不一致，待核验";
      }
    }
  }
  log(`通行证：本次领取 ${passClaimedCount} 次（${passRewardText}）`);

  // 11. 最终只读回读
  tickets = await readRoleTickets();
  lottery = await getLottery();
  war = await getWar();

  if (warnings.length > 0) {
    onStatus("warning", warnings);
  }

  const summary = [
    `签到：${signStatus}`,
    `免费道具：${freeGoodsStatus}`,
    `祈愿：${initialTotal} → ${lottery.total} 抽（单抽 ${singleDraws}、十连 ${tenDraws}，余 5299×${tickets}）`,
    `累计奖励：+${cumulativeClaimedCount}`,
    `任务：+${tasksClaimedCount}（竞技场 ${arenaExecuted} 次）`,
    `通行证：+${passClaimedCount}（${passRewardText}）`,
    ...warnings,
  ].join("；");

  log(`${warnings.length ? "有警告" : "完成"}：${summary}`, warnings.length ? "warning" : "info");
  return summary;
}

// 短期迁移兼容别名，指向唯一执行器
export const runPhoenixPrayer = runDragonTreasure;
