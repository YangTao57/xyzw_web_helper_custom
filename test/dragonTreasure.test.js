// DRAGON_TREASURE_V2_20261215
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DRAGON_TREASURE_CONFIG,
  planNextDraw,
  runDragonTreasure,
} from "../src/utils/batch/dragonTreasure.js";
import {
  batchDragonTreasure,
  batchPhoenixPrayer,
} from "../src/utils/batch/tasksDragonTreasure.js";
import { availableTasks } from "../src/utils/batch/constants.js";
import { createScheduledTaskAdapters } from "../src/utils/batch/scheduledTaskAdapters.js";

const manualFixture = JSON.parse(
  readFileSync(new URL("./fixtures/dragon-treasure-day5-20261215.json", import.meta.url), "utf8"),
);
const DAY = Date.parse("2026-12-15T11:00:00+08:00");
const DAILY_TIME = Math.floor(Date.parse("2026-12-15T00:00:00+08:00") / 1000);
const PASS = DRAGON_TREASURE_CONFIG.passActId;
const SIGN = DRAGON_TREASURE_CONFIG.signActId;
const FREE_ACT = DRAGON_TREASURE_CONFIG.freeGoodsActId;
const FREE_GOODS = DRAGON_TREASURE_CONFIG.freeGoodsId;
const TICKET = DRAGON_TREASURE_CONFIG.ticketItemId;
const DAILY = [261211103, 261211104, 261211105];
const UNKNOWN_PERIOD = Array.from({ length: 13 }, (_, i) => 261211147 + i);
const WRITE_CMDS = new Set([
  "activity_claimsignreward",
  "activity_commonbuygoods",
  "activity_lottery",
  "activity_claimlotterycumulative",
  "activity_warordertaskclaim",
  "fight_startareaarena",
  "activity_warorderrewardclaim",
]);

function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
  };
}

function seedPassRevision(storage, taskClaimed, day = "261215", roleId = 900501) {
  const ids = Object.keys(taskClaimed).filter(id => taskClaimed[id] === true).sort();
  storage.setItem(`xyzw_dragon_treasure_2612111:${roleId}:period:passRevision`, JSON.stringify([day, ids]));
}

function createScenario(opts = {}) {
  const calls = [];
  const successfulWrites = [];
  const storage = opts.storage || createStorage();
  const initialTotal = opts.lotteryNum ?? 0;
  const initialToday = opts.today ?? 0;
  const s = {
    roleId: opts.roleId ?? 900501,
    tickets: opts.tickets ?? 0,
    signed: opts.signed ?? false,
    signRecordMissing: opts.signRecordMissing ?? false,
    signTickets: opts.signTickets ?? 10,
    freeClaimed: opts.freeClaimed ?? false,
    freeRecordMissing: opts.freeRecordMissing ?? false,
    lotteryNum: initialTotal,
    fragProgress: Object.hasOwn(opts, "fragProgress") ? opts.fragProgress : initialTotal,
    cumulativeClaimedMap: structuredClone(opts.cumulativeClaimedMap ?? {}),
    cumulativeThresholds: {
      135: 10, 136: 10, 137: 20, 138: 20,
      139: 50, 140: 50, 141: 50, 142: 50, 143: 50, 144: 50, 145: 60,
      ...(opts.cumulativeThresholds || {}),
    },
    periodThresholds: {
      261211142: 10,
      261211143: 20,
      ...Object.fromEntries(UNKNOWN_PERIOD.map(id => [id, id === 261211147 ? 60 : 1000])),
      ...(opts.periodThresholds || {}),
    },
    arenaTarget: opts.arenaTarget ?? 1,
    battleVersion: opts.battleVersion ?? 240527,
    arenaTargetId: opts.arenaTargetId ?? 705957194,
    dailyTime: opts.dailyTime ?? DAILY_TIME,
    open: opts.open ?? true,
    complete: {
      261211101: opts.loginProgress ?? 1,
      261211102: opts.arenaProgress ?? opts.arena ?? 0,
      261211103: initialToday,
      261211104: initialToday,
      261211105: initialToday,
      261211141: 0,
      261211142: opts.period142 ?? initialTotal,
      261211143: opts.period143 ?? initialTotal,
      ...Object.fromEntries(UNKNOWN_PERIOD.map(id => [id, opts.unknownPeriodProgress ?? initialTotal])),
      ...(opts.complete || {}),
    },
    taskClaimed: {
      261211101: false,
      261211102: false,
      261211103: false,
      261211104: false,
      261211105: false,
      261211141: false,
      261211142: false,
      261211143: false,
      ...Object.fromEntries(UNKNOWN_PERIOD.map(id => [id, false])),
      ...(opts.taskClaimed || {}),
    },
    rewardClaimed: structuredClone(opts.rewardClaimed ?? {}),
    newRewardClaimed: {},
    purchased: opts.purchased ?? false,
    purchased2: false,
    purchased3: false,
    unlockClaimed: false,
    passAvailable: opts.passAvailable ?? false,
    passClaimedOnServer: opts.passClaimedOnServer ?? false,
    passRewardTickets: opts.passRewardTickets ?? 6,
  };

  const buildWar = () => ({
    complete: structuredClone(s.complete),
    taskClaimed: structuredClone(s.taskClaimed),
    rewardClaimed: structuredClone(s.rewardClaimed),
    newRewardClaimed: structuredClone(s.newRewardClaimed),
    dailyTime: s.dailyTime,
    weekTime: s.dailyTime,
    sevenTime: s.dailyTime,
    itemNum: 0,
    purchased: s.purchased,
    purchased2: s.purchased2,
    purchased3: s.purchased3,
    unlockClaimed: s.unlockClaimed,
    phaseTh: 1,
    phaseEndTime: 0,
  });
  const buildCommon = () => {
    const common = {};
    if (!s.signRecordMissing)
      common[SIGN] = { record: s.signed ? { 1: s.dailyTime + 3600 } : {} };
    if (!s.freeRecordMissing)
      common[FREE_ACT] = { record: s.freeClaimed ? { [FREE_GOODS]: 1 } : {} };
    return common;
  };
  const writeSuccess = (cmd, body, response = { code: 0 }) => {
    successfulWrites.push([cmd, structuredClone(body)]);
    return response;
  };
  const serverReject = (cmd, code = 700010, message = "未达到领取条件") => {
    throw Object.assign(new Error(message), { code, requestCmd: cmd });
  };

  const send = async (cmd, body = {}) => {
    calls.push([cmd, structuredClone(body)]);
    if (opts.onSend) {
      const override = await opts.onSend(cmd, body, s);
      if (override !== undefined)
        return override;
    }
    if (cmd === "role_getroleinfo") {
      return { role: { roleId: s.roleId, items: s.tickets > 0 ? { [TICKET]: { quantity: s.tickets } } : {} } };
    }
    if (cmd === "activity_get") {
      return { activity: { warOrderActivityInfo: s.open ? { [PASS]: buildWar() } : {}, commonActivityInfo: buildCommon() } };
    }
    if (cmd === "activity_warorderget") {
      assert.equal(body.actId, PASS);
      return { activity: { warOrderActivityInfo: { [PASS]: buildWar() }, commonActivityInfo: {} } };
    }
    if (cmd === "activity_getlotteryinfo") {
      const lotteryInfo = { lotteryNum: s.lotteryNum, boxPackIdList: [], cumulativeClaimedMap: structuredClone(s.cumulativeClaimedMap) };
      if (s.fragProgress !== undefined)
        lotteryInfo.fragProgress = s.fragProgress;
      if (opts.omitCumulativeMap)
        delete lotteryInfo.cumulativeClaimedMap;
      return { lotteryInfo };
    }
    if (cmd === "activity_claimsignreward") {
      assert.deepEqual(body, { activityId: SIGN, patchDay: 0 });
      s.signed = true;
      s.tickets += s.signTickets;
      return writeSuccess(cmd, body, { code: 0, reward: [{ type: 3, itemId: TICKET, value: s.signTickets }] });
    }
    if (cmd === "activity_commonbuygoods") {
      assert.equal(body.goodsId, FREE_GOODS);
      s.freeClaimed = true;
      s.tickets += 1;
      return writeSuccess(cmd, body, { code: 0, reward: [{ type: 3, itemId: TICKET, value: 1 }] });
    }
    if (cmd === "activity_lottery") {
      assert.ok(body.times === 1 || body.times === 10);
      assert.ok(s.tickets >= body.times, `库存不足：${s.tickets} < ${body.times}`);
      s.tickets -= body.times;
      s.lotteryNum += body.times;
      if (Number.isSafeInteger(s.fragProgress))
        s.fragProgress += body.times;
      for (const id of DAILY) {
        if (Number.isSafeInteger(s.complete[id]))
          s.complete[id] += body.times;
      }
      for (const id of [261211142, 261211143, ...UNKNOWN_PERIOD]) {
        if (Number.isSafeInteger(s.complete[id]))
          s.complete[id] += body.times;
      }
      return writeSuccess(cmd, body, {
        code: 0,
        lotteryInfo: { lotteryNum: s.lotteryNum, fragProgress: s.fragProgress },
        reward: [],
      });
    }
    if (cmd === "activity_claimlotterycumulative") {
      const threshold = s.cumulativeThresholds[body.id];
      if (!threshold || s.lotteryNum < threshold || s.cumulativeClaimedMap[body.id] === true)
        serverReject(cmd);
      s.cumulativeClaimedMap[body.id] = true;
      const ticketReward = body.id === 145 ? 2 : 1;
      s.tickets += ticketReward;
      return writeSuccess(cmd, body, {
        code: 0,
        reward: [{ type: 3, itemId: TICKET, value: ticketReward }],
        lotteryInfo: { lotteryNum: 0, fragProgress: 0, cumulativeClaimedMap: { [body.id]: true } },
      });
    }
    if (cmd === "activity_warordertaskclaim") {
      assert.equal(body.actId, PASS);
      const id = body.missionId;
      const threshold = id === 261211101 ? 1
        : id === 261211102 ? 1
          : DAILY.includes(id) ? 10
            : s.periodThresholds[id];
      if (!threshold || !Number.isSafeInteger(s.complete[id]) || s.complete[id] < threshold || s.taskClaimed[id] === true)
        serverReject(cmd);
      s.taskClaimed[id] = true;
      return writeSuccess(cmd, body, {
        code: 0,
        reward: [{ type: 3, itemId: 5298, value: id === 261211147 ? 800 : 500 }],
        activity: { warOrderActivityInfo: { [PASS]: { taskClaimed: { [id]: true } } } },
      });
    }
    if (cmd === "fight_startlevel")
      return s.battleVersion ? { battleData: { version: s.battleVersion } } : {};
    if (cmd === "arena_startarea")
      return {};
    if (cmd === "arena_getareatarget")
      return s.arenaTargetId ? { roleList: [{ roleId: s.arenaTargetId }] } : { roleList: [] };
    if (cmd === "fight_startareaarena") {
      s.complete[261211102] = 1;
      return writeSuccess(cmd, body, { code: 0 });
    }
    if (cmd === "activity_warorderrewardclaim") {
      if (!s.passAvailable || s.passClaimedOnServer)
        serverReject(cmd, 3500020, "没有可领取奖励");
      s.passAvailable = false;
      s.passClaimedOnServer = true;
      const nextId = Math.max(1330, ...Object.keys(s.rewardClaimed).map(Number)) + 1;
      s.rewardClaimed[nextId] = 1;
      s.tickets += s.passRewardTickets;
      return writeSuccess(cmd, body, {
        code: 0,
        reward: [{ type: 3, itemId: TICKET, value: s.passRewardTickets }],
        activity: { warOrderActivityInfo: { [PASS]: { rewardClaimed: structuredClone(s.rewardClaimed) } } },
      });
    }
    assert.fail(`Unexpected command: ${cmd}`);
  };

  let status = "completed";
  let warnings = [];
  const logs = [];
  const run = (override = {}) => {
    status = "completed";
    warnings = [];
    return runDragonTreasure({
      send,
      storage,
      now: () => DAY,
      expectedRole: s.roleId,
      log: (message) => logs.push(message),
      onStatus: (next, reasons = []) => { status = next; warnings = reasons; },
      ...override,
    });
  };
  return { s, calls, successfulWrites, storage, send, logs, run, getStatus: () => ({ status, warnings }) };
}

const businessWrites = h => h.calls.filter(([cmd]) => WRITE_CMDS.has(cmd));
const draws = h => h.calls.filter(([cmd]) => cmd === "activity_lottery").map(([, body]) => body.times);

test("抽奖规划：零抽只允许十连；已有进度时按单抽补足；不够十张券不强制拆抽", () => {
  assert.equal(planNextDraw(0, 0), 0);
  assert.equal(planNextDraw(0, 9), 0);
  assert.equal(planNextDraw(0, 10), 10);
  assert.equal(planNextDraw(0, 15), 10);
  assert.equal(planNextDraw(1, 9), 1);
  assert.equal(planNextDraw(6, 4), 1);
  assert.equal(planNextDraw(9, 1), 1);
  assert.equal(planNextDraw(10, 99), 0);
  assert.equal(planNextDraw(11, 99), 0);
  assert.throws(() => planNextDraw(-1, 5));
  assert.throws(() => planNextDraw(0, undefined));
});

test("V2完整流程：签到→登录/竞技场→战令检查→十连→累计奖励→每日抽奖任务→通行证", async () => {
  const h = createScenario({ passAvailable: true, passRewardTickets: 6 });
  const summary = await h.run();
  assert.equal(h.s.signed, true);
  assert.equal(h.s.freeClaimed, true);
  assert.equal(h.s.lotteryNum, 10);
  assert.deepEqual(draws(h), [10]);
  assert.ok(h.s.taskClaimed[261211101]);
  assert.ok(h.s.taskClaimed[261211102]);
  assert.ok(DAILY.every(id => h.s.taskClaimed[id]));
  assert.equal(h.calls.filter(([cmd]) => cmd === "fight_startareaarena").length, 1);
  const order = h.successfulWrites.map(([cmd, body]) => cmd === "activity_warordertaskclaim" ? `${cmd}:${body.missionId}` : cmd);
  const at = value => order.indexOf(value);
  assert.ok(at("activity_claimsignreward") < at("activity_warordertaskclaim:261211101"));
  assert.ok(at("activity_warordertaskclaim:261211101") < at("fight_startareaarena"));
  assert.ok(at("fight_startareaarena") < at("activity_lottery"));
  assert.ok(at("activity_lottery") < at("activity_claimlotterycumulative"));
  assert.ok(at("activity_claimlotterycumulative") < at("activity_warordertaskclaim:261211103"));
  assert.ok(at("activity_warorderrewardclaim") < at("activity_lottery"));
  assert.match(summary, /今日祈愿：0 → 10\/10/);
  assert.equal(h.getStatus().status, "completed");
  const before = h.successfulWrites.length;
  await h.run();
  assert.equal(h.successfulWrites.length, before, "同日复跑不得重复签到、抽奖或领奖");
});

test("零抽但只有9张券：不改为9次单抽；仍正常检查和领取其他任务", async () => {
  const claimed = { 261211101: true, 261211102: true, 261211142: true, 261211143: true };
  const h = createScenario({ signed: true, freeClaimed: true, tickets: 9, taskClaimed: claimed, arena: 1 });
  seedPassRevision(h.storage, claimed);
  const summary = await h.run();
  assert.deepEqual(draws(h), []);
  assert.equal(h.s.tickets, 9);
  assert.match(summary, /零抽账号不足 10 张券/);
  assert.equal(h.getStatus().status, "warning");
});

test("今日已抽6次、剩余4张券：只发4次单抽，补足每日10次", async () => {
  const claimed = { 261211101: true, 261211102: true, 261211142: true };
  const h = createScenario({
    signed: true, freeClaimed: true, tickets: 4, lotteryNum: 16, today: 6,
    taskClaimed: claimed, arena: 1,
    cumulativeClaimedMap: { 135: true, 136: true },
  });
  seedPassRevision(h.storage, claimed);
  await h.run();
  assert.deepEqual(draws(h), [1, 1, 1, 1]);
  assert.equal(h.s.lotteryNum, 20);
  assert.deepEqual(DAILY.map(id => h.s.complete[id]), [10, 10, 10]);
  assert.ok(DAILY.every(id => h.s.taskClaimed[id]));
});

test("fragProgress 缺失或非法不再阻断祈愿；以 lotteryNum 和每日任务进度核验", async () => {
  for (const fragProgress of [undefined, null, "invalid"]) {
    const h = createScenario({
      signed: true, freeClaimed: true, tickets: 10, today: 0, lotteryNum: 50,
      fragProgress, arena: 1,
      taskClaimed: { 261211101: true, 261211102: true, 261211142: true, 261211143: true },
      cumulativeClaimedMap: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [135 + i, true])),
    });
    seedPassRevision(h.storage, h.s.taskClaimed);
    await h.run();
    assert.deepEqual(draws(h), [10]);
    assert.equal(h.s.lotteryNum, 60);
  }
});

test("累计奖励领取表缺失只暂停累计领奖，不阻断签到、任务和祈愿", async () => {
  const claimed = { 261211101: true, 261211102: true, 261211142: true, 261211143: true };
  const h = createScenario({
    signed: true, freeClaimed: true, tickets: 10, lotteryNum: 50, today: 0,
    taskClaimed: claimed, arena: 1, omitCumulativeMap: true,
  });
  seedPassRevision(h.storage, claimed);
  await h.run();
  assert.deepEqual(draws(h), [10]);
  assert.equal(h.successfulWrites.filter(([cmd]) => cmd === "activity_claimlotterycumulative").length, 0);
  assert.equal(h.s.lotteryNum, 60);
});

test("103/104/105缺失或冲突只暂停抽奖，不阻断签到、登录任务、竞技场和其他领奖", async () => {
  const h = createScenario({
    signed: false, freeClaimed: true, tickets: 20, lotteryNum: 50,
    complete: { 261211103: 0, 261211104: 5, 261211105: 5 },
    taskClaimed: { 261211142: true, 261211143: true },
    arena: 1,
    cumulativeClaimedMap: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [135 + i, true])),
  });
  const summary = await h.run();
  assert.equal(h.s.signed, true);
  assert.ok(h.s.taskClaimed[261211101]);
  assert.deepEqual(draws(h), []);
  assert.match(summary, /今日祈愿进度缺失或不一致/);
  assert.ok(h.successfulWrites.some(([cmd]) => cmd === "activity_claimsignreward"));
  assert.ok(h.successfulWrites.some(([cmd]) => cmd === "activity_warordertaskclaim"));
});

test("周期142与累计lotteryNum不相等，不再成为每日抽奖的全局阻断条件", async () => {
  const claimed = { 261211101: true, 261211102: true, 261211143: true };
  const h = createScenario({
    signed: true, freeClaimed: true, tickets: 10, lotteryNum: 50, today: 0,
    period142: 49, taskClaimed: claimed, arena: 1,
    cumulativeClaimedMap: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [135 + i, true])),
  });
  seedPassRevision(h.storage, claimed);
  await h.run();
  assert.deepEqual(draws(h), [10]);
  assert.equal(h.s.lotteryNum, 60);
});

test("抽奖未决未能核销时只冻结抽奖，签到、登录、竞技场和通行证仍可继续", async () => {
  const key = "xyzw_dragon_treasure_2612111:900501:day:261215:draw:10";
  const storage = createStorage({ [key]: JSON.stringify({ size: 10, beforeDaily: 0, beforeTotal: 50, beforeTickets: 10 }) });
  const h = createScenario({ storage, signed: false, freeClaimed: true, tickets: 10, lotteryNum: 50, today: 0, arena: 1 });
  const summary = await h.run();
  assert.deepEqual(draws(h), []);
  assert.equal(h.s.signed, true);
  assert.ok(h.s.taskClaimed[261211101]);
  assert.ok(h.s.taskClaimed[261211102]);
  assert.ok(storage.getItem(key));
  assert.match(summary, /暂停后续抽奖/);
});

test("抽奖未决可由累计次数和当日进度核销；中途返券导致库存变化不再误判", async () => {
  const key = "xyzw_dragon_treasure_2612111:900501:day:261215:draw:10";
  const storage = createStorage({ [key]: JSON.stringify({ size: 10, beforeDaily: 0, beforeTotal: 50, beforeTickets: 10 }) });
  const claimed = {
    261211101: true, 261211102: true,
    261211103: true, 261211104: true, 261211105: true,
    261211142: true, 261211143: true,
  };
  const h = createScenario({
    storage, signed: true, freeClaimed: true, tickets: 23, lotteryNum: 60, today: 10,
    taskClaimed: claimed, arena: 1,
    cumulativeClaimedMap: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [135 + i, true])),
  });
  seedPassRevision(storage, claimed);
  await h.run();
  assert.equal(storage.getItem(key), null);
  assert.deepEqual(draws(h), []);
  assert.equal(h.s.tickets, 23);
});

test("累计奖励145在累计60时自动补领；增量回包lotteryNum=0不重置累计", async () => {
  const map = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [135 + i, true]));
  const claimed = { 261211101: true, 261211102: true, 261211103: true, 261211104: true, 261211105: true, 261211142: true, 261211143: true };
  const h = createScenario({
    signed: true, freeClaimed: true, tickets: 0, lotteryNum: 60, today: 10,
    taskClaimed: claimed, arena: 1, cumulativeClaimedMap: map,
  });
  seedPassRevision(h.storage, claimed);
  await h.run();
  assert.deepEqual(h.successfulWrites.filter(([cmd]) => cmd === "activity_claimlotterycumulative").map(([, body]) => body.id), [145]);
  assert.equal(h.s.cumulativeClaimedMap[145], true);
  assert.equal(h.s.lotteryNum, 60);
});

test("周期147–159逐项由服务器判断：147已实测可领，其他未达标只跳过，不中断每日任务", async () => {
  const map = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [135 + i, true]));
  const claimed = { 261211101: true, 261211102: true, 261211142: true, 261211143: true };
  const h = createScenario({
    signed: true, freeClaimed: true, tickets: 0, lotteryNum: 60, today: 10,
    taskClaimed: claimed, arena: 1, cumulativeClaimedMap: map,
    periodThresholds: { 261211147: 60, ...Object.fromEntries(UNKNOWN_PERIOD.slice(1).map(id => [id, 1000])) },
  });
  seedPassRevision(h.storage, claimed);
  await h.run();
  assert.equal(h.s.taskClaimed[261211147], true);
  assert.ok(DAILY.every(id => h.s.taskClaimed[id]));
  assert.ok(h.successfulWrites.some(([cmd, body]) => cmd === "activity_warordertaskclaim" && body.missionId === 261211147));
  assert.equal(h.getStatus().warnings.some(message => /147–159 阈值待核验/.test(message)), false);
  const probeKeys = [...h.storage.map.keys()].filter(key => /:probe:26121115\d$/.test(key));
  assert.ok(probeKeys.length > 0, "未达标任务应保存当前进度探测记录，避免同状态重复请求");
});

test("累计奖励700010按累计次数缓存；累计数未变化时不重复探测", async () => {
  const map = { 135: true, 136: true, 137: true, 138: true };
  const claimed = { 261211101: true, 261211102: true, 261211103: true, 261211104: true, 261211105: true, 261211142: true, 261211143: true };
  const h = createScenario({
    signed: true, freeClaimed: true, tickets: 0, lotteryNum: 50, today: 10,
    taskClaimed: claimed, arena: 1, cumulativeClaimedMap: map,
    cumulativeThresholds: { 139: 1000, 140: 1000, 141: 1000, 142: 1000, 143: 1000, 144: 1000 },
  });
  seedPassRevision(h.storage, claimed);
  await h.run();
  const first = h.calls.filter(([cmd]) => cmd === "activity_claimlotterycumulative").length;
  assert.equal(first, 6);
  const before = h.calls.length;
  await h.run();
  assert.equal(h.calls.slice(before).filter(([cmd]) => cmd === "activity_claimlotterycumulative").length, 0);
});

test("周期任务700010的未达标结果按进度缓存；同进度复跑不重复探测", async () => {
  const claimed = { 261211101: true, 261211102: true, 261211142: true, 261211143: true, ...Object.fromEntries(DAILY.map(id => [id, true])) };
  const h = createScenario({
    signed: true, freeClaimed: true, tickets: 0, lotteryNum: 60, today: 10,
    taskClaimed: claimed, arena: 1,
    cumulativeClaimedMap: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [135 + i, true])),
    periodThresholds: Object.fromEntries(UNKNOWN_PERIOD.map(id => [id, 1000])),
  });
  seedPassRevision(h.storage, claimed);
  await h.run();
  const firstProbeCount = h.calls.filter(([cmd, body]) => cmd === "activity_warordertaskclaim" && UNKNOWN_PERIOD.includes(body.missionId)).length;
  assert.equal(firstProbeCount, 13);
  const before = h.calls.length;
  await h.run();
  const secondProbeCount = h.calls.slice(before).filter(([cmd, body]) => cmd === "activity_warordertaskclaim" && UNKNOWN_PERIOD.includes(body.missionId)).length;
  assert.equal(secondProbeCount, 0);
});

test("手动操作日志回放：10次签到资源→登录/竞技场领奖→十连→145→每日任务→147→通行证", async () => {
  const initialClaimed = {
    261211141: true, 261211142: true, 261211143: true,
    261211144: true, 261211145: true, 261211146: true,
  };
  const storage = createStorage();
  const h = createScenario({
    storage,
    signed: false,
    freeClaimed: true,
    tickets: 0,
    lotteryNum: 50,
    fragProgress: 10,
    today: 0,
    loginProgress: 70,
    arenaProgress: 6,
    taskClaimed: initialClaimed,
    complete: Object.fromEntries(UNKNOWN_PERIOD.map(id => [id, 50])),
    cumulativeClaimedMap: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [135 + i, true])),
    rewardClaimed: Object.fromEntries(Array.from({ length: 15 }, (_, i) => [1331 + i, 1])),
    periodThresholds: { 261211147: 60, ...Object.fromEntries(UNKNOWN_PERIOD.slice(1).map(id => [id, 1000])) },
    passAvailable: true,
    passRewardTickets: 6,
  });
  const postLoginArena = { ...initialClaimed, 261211101: true, 261211102: true };
  seedPassRevision(storage, postLoginArena);
  await h.run();
  const successful = h.successfulWrites.map(([cmd, body]) => cmd === "activity_warordertaskclaim" ? { cmd, missionId: body.missionId } : cmd === "activity_lottery" ? { cmd, times: body.times } : cmd === "activity_claimlotterycumulative" ? { cmd, id: body.id } : cmd);
  assert.deepEqual(successful, manualFixture.successfulWrites);
  assert.equal(h.s.lotteryNum, 60);
  assert.equal(h.s.fragProgress, 20);
  assert.equal(h.s.cumulativeClaimedMap[145], true);
  assert.equal(h.s.taskClaimed[261211147], true);
  assert.equal(h.s.rewardClaimed[1346], 1);
  assert.equal(h.s.tickets, 8);
});

test("签到/任务/通行证某一笔待核验时，只冻结该笔，不阻断其他步骤", async () => {
  const key = "xyzw_dragon_treasure_2612111:900501:day:261215:task:261211101";
  const storage = createStorage({ [key]: JSON.stringify({ actId: PASS, missionId: 261211101, at: DAY - 1000 }) });
  const h = createScenario({ storage, signed: false, freeClaimed: true, tickets: 10, today: 0, arena: 1 });
  await h.run();
  assert.equal(h.s.signed, true);
  assert.deepEqual(draws(h), [10]);
  assert.equal(h.s.taskClaimed[261211101], false);
  assert.ok(h.s.taskClaimed[261211102]);
  assert.ok(h.s.taskClaimed[261211103]);
});

test("角色不匹配或用户停止时，任何业务写请求都不得发送", async () => {
  const h = createScenario({ signed: false, freeClaimed: false, tickets: 10 });
  await assert.rejects(() => h.run({ expectedRole: 999999 }), /所选账号/);
  assert.equal(businessWrites(h).length, 0);
  await assert.rejects(() => h.run({ stopped: () => true }), /用户已停止/);
  assert.equal(businessWrites(h).length, 0);
});

test("签到与免费道具请求超时但服务器已执行时，独立回读核销，不重复发送", async () => {
  const h = createScenario({ signed: false, freeClaimed: false, tickets: 0, arena: 1, taskClaimed: { 261211102: true } , onSend(cmd, body, s) {
    if (cmd === "activity_claimsignreward") {
      s.signed = true;
      s.tickets += 10;
      throw new Error("模拟签到回执超时");
    }
    if (cmd === "activity_commonbuygoods") {
      s.freeClaimed = true;
      s.tickets += 1;
      throw new Error("模拟免费道具回执超时");
    }
  } });
  await h.run();
  assert.equal(h.s.signed, true);
  assert.equal(h.s.freeClaimed, true);
  assert.equal(h.storage.getItem("xyzw_dragon_treasure_2612111:900501:day:261215:sign"), null);
  assert.equal(h.storage.getItem("xyzw_dragon_treasure_2612111:900501:day:261215:freeGoods"), null);
  assert.equal(h.calls.filter(([cmd]) => cmd === "activity_claimsignreward").length, 1);
  assert.equal(h.calls.filter(([cmd]) => cmd === "activity_commonbuygoods").length, 1);
});

test("累计145领奖超时但领取标记已到账时，独立回读核销未决", async () => {
  const map = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [135 + i, true]));
  const claimed = { 261211101: true, 261211102: true, 261211103: true, 261211104: true, 261211105: true, 261211142: true, 261211143: true };
  const h = createScenario({
    signed: true, freeClaimed: true, tickets: 0, lotteryNum: 60, today: 10,
    taskClaimed: claimed, arena: 1, cumulativeClaimedMap: map,
    onSend(cmd, body, s) {
      if (cmd === "activity_claimlotterycumulative" && body.id === 145) {
        s.cumulativeClaimedMap[145] = true;
        s.tickets += 2;
        throw new Error("模拟累计领奖回执超时");
      }
    },
  });
  seedPassRevision(h.storage, claimed);
  await h.run();
  assert.equal(h.s.cumulativeClaimedMap[145], true);
  assert.equal(h.storage.getItem("xyzw_dragon_treasure_2612111:900501:period:cumulative:145"), null);
});

test("任务领奖超时但服务器已领取时核销；未确认时保留单项未决且复跑不重复发送", async () => {
  const applied = createScenario({
    signed: true, freeClaimed: true, tickets: 0, lotteryNum: 0, today: 0,
    onSend(cmd, body, s) {
      if (cmd === "activity_warordertaskclaim" && body.missionId === 261211101) {
        s.taskClaimed[261211101] = true;
        throw new Error("模拟任务领奖回执超时");
      }
    },
  });
  await applied.run();
  assert.equal(applied.s.taskClaimed[261211101], true);
  assert.equal(applied.storage.getItem("xyzw_dragon_treasure_2612111:900501:day:261215:task:261211101"), null);

  const unresolved = createScenario({
    signed: true, freeClaimed: true, tickets: 0, lotteryNum: 0, today: 0,
    onSend(cmd, body) {
      if (cmd === "activity_warordertaskclaim" && body.missionId === 261211101)
        throw new Error("模拟任务领奖未执行且回执超时");
    },
  });
  await unresolved.run();
  const key = "xyzw_dragon_treasure_2612111:900501:day:261215:task:261211101";
  assert.ok(unresolved.storage.getItem(key));
  const attempts = unresolved.calls.filter(([cmd, body]) => cmd === "activity_warordertaskclaim" && body.missionId === 261211101).length;
  await unresolved.run();
  assert.equal(unresolved.calls.filter(([cmd, body]) => cmd === "activity_warordertaskclaim" && body.missionId === 261211101).length, attempts);
});

test("写前无法持久化抽奖未决记录时，禁止发送抽奖请求", async () => {
  const storage = createStorage();
  const originalSet = storage.setItem;
  storage.setItem = (key, value) => {
    if (key.endsWith(":draw:10"))
      throw new Error("模拟存储失败");
    originalSet(key, value);
  };
  const h = createScenario({ signed: true, freeClaimed: true, tickets: 10, today: 0, lotteryNum: 50, arena: 1, storage });
  await h.run();
  assert.deepEqual(draws(h), []);
});

test("跨日旧抽奖未决可用累计次数核销，不依赖当天任务计数和库存精确差", async () => {
  const key = "xyzw_dragon_treasure_2612111:900501:day:261214:draw:10";
  const storage = createStorage({ [key]: JSON.stringify({ size: 10, beforeDaily: 0, beforeTotal: 50, beforeTickets: 10 }) });
  const claimed = { 261211101: true, 261211102: true, 261211103: true, 261211104: true, 261211105: true, 261211142: true, 261211143: true };
  const h = createScenario({
    storage, signed: true, freeClaimed: true, tickets: 0, lotteryNum: 60, today: 0,
    taskClaimed: claimed, arena: 1,
    cumulativeClaimedMap: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [135 + i, true])),
  });
  seedPassRevision(storage, claimed);
  await h.run();
  assert.equal(storage.getItem(key), null);
  assert.deepEqual(draws(h), []);
});

test("活动第七天不自动清券或兑换；过期活动不发送业务写请求", async () => {
  const day7 = Date.parse("2026-12-17T11:00:00+08:00");
  const day7Midnight = Math.floor(Date.parse("2026-12-17T00:00:00+08:00") / 1000);
  const h = createScenario({ dailyTime: day7Midnight, signed: true, freeClaimed: true, tickets: 20, lotteryNum: 60, today: 0, arena: 1 });
  const result = await h.run({ now: () => day7 });
  assert.deepEqual(draws(h), []);
  assert.doesNotMatch(JSON.stringify(businessWrites(h)), /activity_exchange/);
  assert.match(result, /第 7 天清券和兑换暂不执行/);
});

test("批量入口与自建定时任务仍共用同一执行器，旧 key 保持兼容，不污染普通日常和自动周计划", async () => {
  assert.equal(batchPhoenixPrayer, batchDragonTreasure);
  const dragonTasks = availableTasks.filter(task => task.label === "巧龙寻宝" || task.value === "batchPhoenixPrayer");
  assert.equal(dragonTasks.length, 1);
  assert.deepEqual(dragonTasks[0], { label: "巧龙寻宝", value: "batchPhoenixPrayer" });
  const dailyRunner = readFileSync(new URL("../src/utils/dailyTaskRunner.js", import.meta.url), "utf8");
  const weeklyPlan = readFileSync(new URL("../src/utils/autoSchedule/weeklyPlan.js", import.meta.url), "utf8");
  assert.doesNotMatch(dailyRunner, /dragonTreasure|batchDragonTreasure|2612111/);
  assert.doesNotMatch(weeklyPlan, /dragonTreasure|batchDragonTreasure|2612111/);

  let scheduledCalls = 0;
  const adapters = createScheduledTaskAdapters({
    deps: {
      selectedTokens: { value: ["a"] },
      tokens: { value: [{ id: "a", name: "A" }] },
      tokenStatus: { value: {} },
      isRunning: { value: false },
      shouldStop: { value: false },
      currentRunningTokenId: { value: null },
      tokenStore: { sendMessageWithPromise: async () => ({}) },
      addLog: () => {},
      message: { error: () => {}, warning: () => {}, success: () => {} },
    },
    storage: createStorage(),
    locks: { request: async (_name, _options, fn) => fn({}) },
    openReadOnly: async () => {},
    closeReadOnly: async () => {},
    factories: {
      createTasksBonfire: () => ({}),
      batchDragonTreasure: async () => { scheduledCalls++; return []; },
      createTasksJianghuMarket: () => ({}),
      createTasksApex: () => ({}),
      createMarketLedger: () => ({}),
      normalizeMarketList: () => [],
    },
  });
  await adapters.batchPhoenixPrayer();
  assert.equal(scheduledCalls, 1);
});
