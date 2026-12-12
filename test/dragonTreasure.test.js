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

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/dragon-treasure-live-20261211.json", import.meta.url), "utf8"),
);

const DAY_MS = Date.parse("2026-12-11T16:00:00+08:00");
const DAILY_TIME = fixture.serverDailyTime;
const D2 = DAILY_TIME + 86400;
const DAILY_DRAWS = [261211103, 261211104, 261211105];
const PASS = DRAGON_TREASURE_CONFIG.passActId;
const SIGN = DRAGON_TREASURE_CONFIG.signActId;
const FREE_ACT = DRAGON_TREASURE_CONFIG.freeGoodsActId;
const FREE_GOODS = DRAGON_TREASURE_CONFIG.freeGoodsId;
const TICKET = DRAGON_TREASURE_CONFIG.ticketItemId;

function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function createScenario(opts = {}) {
  const calls = [];
  const storage = opts.storage || createStorage();
  const s = {
    roleId: opts.roleId ?? 900501,
    tickets: opts.tickets ?? 0,
    signed: opts.signed ?? false,
    signRecordMissing: opts.signRecordMissing ?? false,
    freeClaimed: opts.freeClaimed ?? false,
    freeRecordMissing: opts.freeRecordMissing ?? false,
    lotteryNum: opts.lotteryNum ?? 0,
    fragProgress: opts.fragProgress ?? (opts.lotteryNum ?? 0),
    cumulativeClaimedMap: structuredClone(opts.cumulativeClaimedMap ?? {}),
    arena: opts.arena ?? 0,
    dailyTime: opts.dailyTime ?? DAILY_TIME,
    open: opts.open ?? true,
    battleVersion: opts.battleVersion ?? 240527,
    targetId: opts.targetId ?? 705957194,
    complete: {
      261211101: 1,
      261211102: opts.arena ?? 0,
      261211103: opts.today ?? opts.lotteryNum ?? 0,
      261211104: opts.today ?? opts.lotteryNum ?? 0,
      261211105: opts.today ?? opts.lotteryNum ?? 0,
      261211141: 0,
      261211142: opts.lotteryNum ?? 0,
      ...(opts.includeUnknownPeriod
        ? { 261211143: opts.lotteryNum ?? 0, 261211159: opts.lotteryNum ?? 0 }
        : {}),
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
      ...(opts.taskClaimed || {}),
    },
    rewardClaimed: structuredClone(opts.rewardClaimed ?? {}),
    newRewardClaimed: {},
    purchased: false,
    purchased2: false,
    purchased3: false,
    unlockClaimed: false,
    passClaimedOnServer: opts.passClaimedOnServer ?? false,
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
    if (!s.signRecordMissing) {
      const prior = s.dailyTime === D2 ? { 1: fixture.signTimestamp } : {};
      common[SIGN] = { record: s.signed ? { ...prior, [1 + (s.dailyTime - DAILY_TIME) / 86400]: s.dailyTime + 3600 } : prior };
    }
    if (!s.freeRecordMissing) {
      common[FREE_ACT] = { record: s.freeClaimed ? { [FREE_GOODS]: 1 } : {} };
    }
    return common;
  };

  const send = async (cmd, body = {}) => {
    calls.push([cmd, structuredClone(body)]);
    if (opts.onSend) {
      const override = await opts.onSend(cmd, body, s);
      if (override !== undefined) return override;
    }
    if (cmd === "role_getroleinfo") {
      return {
        role: {
          roleId: s.roleId,
          items: s.tickets > 0 ? { [TICKET]: { quantity: s.tickets } } : {},
        },
      };
    }
    if (cmd === "activity_get") {
      return {
        activity: {
          warOrderActivityInfo: s.open ? { [PASS]: buildWar() } : {},
          commonActivityInfo: buildCommon(),
        },
      };
    }
    if (cmd === "activity_warorderget") {
      assert.equal(body.actId, PASS);
      return {
        activity: {
          warOrderActivityInfo: { [PASS]: buildWar() },
          commonActivityInfo: {},
        },
      };
    }
    if (cmd === "activity_getlotteryinfo") {
      return {
        lotteryInfo: {
          lotteryNum: s.lotteryNum,
          fragProgress: s.fragProgress,
          boxPackIdList: [],
          cumulativeClaimedMap: structuredClone(s.cumulativeClaimedMap),
        },
      };
    }
    if (cmd === "activity_claimsignreward") {
      assert.equal(body.activityId, SIGN);
      assert.equal(body.patchDay, 0);
      s.signed = true;
      s.tickets += opts.signTickets ?? 10;
      return {
        code: 0,
        reward: opts.signTickets === 0 ? [{ type: 3, itemId: 1001, value: 30 }] : fixture.observedFirstRun.signReward,
        activity: {
          commonActivityInfo: {
            [SIGN]: buildCommon()[SIGN],
          },
        },
      };
    }
    if (cmd === "activity_commonbuygoods") {
      assert.equal(body.goodsId, FREE_GOODS);
      s.freeClaimed = true;
      s.tickets += 1;
      return {
        code: 0,
        reward: fixture.observedFirstRun.freeGoodsReward,
      };
    }
    if (cmd === "activity_lottery") {
      assert.ok(body.times === 1 || body.times === 10);
      assert.ok(s.tickets >= body.times);
      s.tickets -= body.times;
      s.lotteryNum += body.times;
      s.fragProgress += body.times;
      for (const id of [261211103, 261211104, 261211105, 261211142]) {
        s.complete[id] = (s.complete[id] || 0) + body.times;
      }
      if (opts.includeUnknownPeriod) {
        s.complete[261211143] = s.lotteryNum;
        s.complete[261211159] = s.lotteryNum;
      }
      return {
        code: 0,
        lotteryInfo: { lotteryNum: s.lotteryNum, fragProgress: s.fragProgress },
        lotteryPackIdList: body.times === 1 ? [1124] : Array.from({ length: 10 }, (_, i) => 1125 + i),
        reward: fixture.observedFirstRun.singleDrawReward,
      };
    }
    if (cmd === "activity_claimlotterycumulative") {
      // 实服 137 和 138 各返 1 张券。此处只模拟券和领取标记。
      assert.ok([135, 136, 137, 138].includes(body.id));
      assert.ok(s.lotteryNum >= (body.id >= 137 ? 20 : 10));
      assert.ok(!s.cumulativeClaimedMap[body.id]);
      s.cumulativeClaimedMap[body.id] = true;
      s.tickets += 1;
      // 复现真实增量回包 lotteryNum: 0
      return {
        code: 0,
        reward: [{ type: 3, itemId: TICKET, value: 1 }],
        lotteryInfo: {
          lotteryNum: 0,
          cumulativeClaimedMap: { [body.id]: true },
        },
      };
    }
    if (cmd === "activity_warordertaskclaim") {
      assert.equal(body.actId, PASS);
      assert.ok(!s.taskClaimed[body.missionId]);
      s.taskClaimed[body.missionId] = true;
      return {
        code: 0,
        activity: {
          warOrderActivityInfo: {
            [PASS]: { taskClaimed: { [body.missionId]: true } },
          },
        },
      };
    }
    if (cmd === "fight_startlevel") {
      return s.battleVersion ? { battleData: { version: s.battleVersion } } : {};
    }
    if (cmd === "arena_startarea") return {};
    if (cmd === "arena_getareatarget") {
      assert.deepEqual(body, { refresh: false });
      return s.targetId ? { roleList: [{ roleId: s.targetId }] } : { roleList: [] };
    }
    if (cmd === "fight_startareaarena") {
      assert.equal(body.battleVersion, s.battleVersion);
      assert.equal(body.targetId, s.targetId);
      s.arena = 1;
      s.complete[261211102] = 1;
      return {};
    }
    if (cmd === "activity_warorderrewardclaim") {
      assert.equal(body.actId, PASS);
      if (s.passClaimedOnServer) {
        throw Object.assign(new Error("没有可领取奖励"), { code: 3500020, requestCmd: cmd });
      }
      s.passClaimedOnServer = true;
      s.rewardClaimed = { 1331: 1, 1332: 1, 1333: 1 };
      s.tickets += 7;
      return {
        code: 0,
        reward: fixture.observedFirstRun.passReward,
        activity: {
          warOrderActivityInfo: {
            [PASS]: { rewardClaimed: structuredClone(s.rewardClaimed) },
          },
        },
      };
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
      now: () => DAY_MS + (s.dailyTime === DAILY_TIME - 86400 ? 0 : (s.dailyTime - DAILY_TIME) * 1000),
      expectedRole: s.roleId,
      log: (m) => logs.push(m),
      onStatus: (st, w = []) => { status = st; warnings = w; },
      ...override,
    });
  };

  return { s, calls, storage, send, logs, run, getStatus: () => ({ status, warnings }) };
}

const WRITE_CMDS = new Set([
  "activity_claimsignreward",
  "activity_commonbuygoods",
  "activity_lottery",
  "activity_claimlotterycumulative",
  "activity_warordertaskclaim",
  "fight_startareaarena",
  "activity_warorderrewardclaim",
]);

test("1. 首次执行完整流程：签到10+免费1→仅十连(10抽)→累计135/136→周期142→每日101/103/104/105→竞技场1次+102→免费通行证", async () => {
  const h = createScenario();
  const summary = await h.run();
  assert.equal(h.getStatus().status, "completed");
  assert.equal(h.s.signed, true);
  assert.equal(h.s.freeClaimed, true);
  assert.equal(h.s.lotteryNum, 10);
  assert.deepEqual(
    h.calls.filter(([c]) => c === "activity_lottery").map(([, b]) => b.times),
    [10],
  );
  assert.equal(h.s.cumulativeClaimedMap[135], true);
  assert.equal(h.s.cumulativeClaimedMap[136], true);
  assert.equal(h.calls.filter(([c]) => c === "fight_startareaarena").length, 1);
  const claimedIds = h.calls
    .filter(([c]) => c === "activity_warordertaskclaim")
    .map(([, b]) => b.missionId);
  assert.deepEqual(claimedIds, [261211142, 261211101, 261211103, 261211104, 261211105, 261211102]);
  assert.deepEqual(h.s.rewardClaimed, { 1331: 1, 1332: 1, 1333: 1 });
  assert.equal(h.s.tickets, 10); // 11 - 10 + 2 + 7
  assert.match(summary, /今日祈愿：0 → 10\/10/);
  assert.match(summary, /累计祈愿：0 → 10 抽/);
  assert.deepEqual([...h.storage.map.keys()].map(k => k.split(":").pop()).sort(), ["drawProgress", "passRevision"]);
});

test("2-4. 当日已签到、免费商品已领、祈愿及奖励已全部完成：重复运行零写请求", async () => {
  const h = createScenario();
  await h.run();
  const afterFirst = h.calls.length;
  await h.run();
  const secondCalls = h.calls.slice(afterFirst);
  assert.equal(secondCalls.filter(([c]) => WRITE_CMDS.has(c)).length, 0);
  assert.equal(secondCalls.filter(([c]) => c === "activity_claimsignreward").length, 0);
  assert.equal(secondCalls.filter(([c]) => c === "activity_commonbuygoods").length, 0);
});

test("5. 当日限额与库存共同约束单抽和十连，累计奖励不扩大预算", async () => {
  for (const [done, balance, expected] of [[0, 0, 0], [0, 1, 1], [0, 5, 1], [0, 10, 10], [0, 11, 10], [1, 10, 1], [9, 10, 1], [10, 99, 0], [11, 20, 0]]) {
    assert.equal(planNextDraw(done, balance), expected);
  }
  assert.throws(() => planNextDraw(-1, 5));
  assert.throws(() => planNextDraw(0, undefined));
  for (const tickets of [10, 11, 20]) {
    const h = createScenario({ signed: true, freeClaimed: true, tickets, arena: 1 });
    await h.run();
    assert.deepEqual(h.calls.filter(([c]) => c === "activity_lottery").map(([, b]) => b.times), [10]);
    assert.equal(h.s.lotteryNum, 10);
    assert.equal(h.s.taskClaimed[261211142], true);
    assert.equal(h.calls.filter(([c]) => c === "activity_claimlotterycumulative").length, 2);
    assert.equal(h.getStatus().status, "completed");
  }
  const hOne = createScenario({ signed: true, freeClaimed: true, tickets: 1, arena: 1, passClaimedOnServer: true });
  const summary = await hOne.run();
  assert.deepEqual(hOne.calls.filter(([c]) => c === "activity_lottery").map(([, b]) => b.times), [1]);
  assert.equal(hOne.s.taskClaimed[261211142], false);
  assert.equal(hOne.s.taskClaimed[261211103], false);
  assert.match(summary, /还差 9 抽/);
});

test("6. 累计奖励增量回包 lotteryNum:0 不得重置总次数，以独立 activity_getlotteryinfo 为准", async () => {
  const h = createScenario({ signed: true, freeClaimed: true, tickets: 0, lotteryNum: 11, arena: 1 });
  const summary = await h.run();
  assert.equal(h.s.cumulativeClaimedMap[135], true);
  assert.equal(h.s.cumulativeClaimedMap[136], true);
  assert.match(summary, /11 → 11 抽/);
  const getLotteryCalls = h.calls.filter(([c]) => c === "activity_getlotteryinfo").length;
  assert.ok(getLotteryCalls >= 4);
});

test("7. cumulativeClaimedMap 省略(空map)兼容、类型错误 fail-closed；135 已领 136 未领仅领 136；两档均已领零写入", async () => {
  const hOmittedEmpty = createScenario({
    signed: true,
    freeClaimed: true,
    lotteryNum: 0,
    arena: 1,
    passClaimedOnServer: true,
    onSend: (cmd) => (cmd === "activity_getlotteryinfo" ? { lotteryInfo: {} } : undefined),
  });
  await hOmittedEmpty.run();
  assert.equal(hOmittedEmpty.getStatus().status, "warning");
  assert.ok(hOmittedEmpty.getStatus().warnings.some((w) => /还差 10 抽/.test(w)));

  const hNullMap = createScenario({
    onSend: (cmd) => (cmd === "activity_getlotteryinfo"
      ? { lotteryInfo: { lotteryNum: 11, fragProgress: 11, cumulativeClaimedMap: null } }
      : undefined),
  });
  await assert.rejects(() => hNullMap.run(), /cumulativeClaimedMap/);

  const hBadType = createScenario({
    onSend: (cmd) => (cmd === "activity_getlotteryinfo"
      ? { lotteryInfo: { lotteryNum: 11, fragProgress: 11, cumulativeClaimedMap: { 135: "yes" } } }
      : undefined),
  });
  await assert.rejects(() => hBadType.run(), /类型异常/);

  const hHalf = createScenario({
    signed: true, freeClaimed: true, lotteryNum: 11, arena: 1,
    cumulativeClaimedMap: { 135: true },
  });
  await hHalf.run();
  assert.deepEqual(
    hHalf.calls.filter(([c]) => c === "activity_claimlotterycumulative").map(([, b]) => b.id),
    [136],
  );

  const hBoth = createScenario({
    signed: true, freeClaimed: true, lotteryNum: 11, arena: 1,
    cumulativeClaimedMap: { 135: true, 136: true },
  });
  await hBoth.run();
  assert.equal(hBoth.calls.filter(([c]) => c === "activity_claimlotterycumulative").length, 0);
});

test("8-12. 任务领取资格：已达标只领一次、已领不发、不足不发、周期142领取、143未满20、未知144-159不因complete=11领取", async () => {
  const h = createScenario({
    signed: true,
    freeClaimed: true,
    lotteryNum: 11,
    arena: 1,
    includeUnknownPeriod: true,
    cumulativeClaimedMap: { 135: true, 136: true },
    taskClaimed: { 261211101: true },
    today: 0,
    dailyTime: D2,
    passClaimedOnServer: true,
  });
  await h.run();
  const claimedIds = h.calls
    .filter(([c]) => c === "activity_warordertaskclaim")
    .map(([, b]) => b.missionId);
  assert.ok(claimedIds.includes(261211142));
  assert.ok(!claimedIds.includes(261211101)); // 已领不发
  assert.ok(!claimedIds.includes(261211105)); // 不足不发
  assert.ok(!claimedIds.includes(261211141)); // 盐场不发
  assert.ok(!claimedIds.includes(261211143)); // 20 抽未到
  assert.ok(!claimedIds.includes(261211159)); // 未知周期不发
  assert.equal(h.getStatus().status, "warning");
  assert.ok(h.getStatus().warnings.some((w) => /261211159/.test(w)));
});

test("13-17. 竞技场分支：已完成零挑战只领奖、已领零请求、缺battleVersion拒发、超时保留未决且回读确认后解除", async () => {
  // 13. 已完成未领取
  const hDone = createScenario({ signed: true, freeClaimed: true, lotteryNum: 11, arena: 1, cumulativeClaimedMap: { 135: true, 136: true } });
  await hDone.run();
  assert.equal(hDone.calls.filter(([c]) => c === "fight_startareaarena").length, 0);
  assert.equal(hDone.s.taskClaimed[261211102], true);

  // 14. 已领取
  const hClaimed = createScenario({
    signed: true, freeClaimed: true, lotteryNum: 11, arena: 1,
    cumulativeClaimedMap: { 135: true, 136: true },
    taskClaimed: { 261211102: true },
  });
  await hClaimed.run();
  assert.equal(hClaimed.calls.filter(([c]) => c.startsWith("arena_") || c === "fight_startareaarena").length, 0);

  // 16. 缺少 battleVersion 不得发送 fight_startareaarena
  const hNoVer = createScenario({ signed: true, freeClaimed: true, lotteryNum: 11, arena: 0, battleVersion: 0, cumulativeClaimedMap: { 135: true, 136: true } });
  await assert.rejects(() => hNoVer.run(), /battleVersion/);
  assert.equal(hNoVer.calls.filter(([c]) => c === "fight_startareaarena").length, 0);

  // 17. 竞技场请求超时：保留未决，再次运行不重发挑战；服务器确认完成后解除未决并领奖
  let arenaWrites = 0;
  const hTimeout = createScenario({
    signed: true, freeClaimed: true, lotteryNum: 11, arena: 0,
    cumulativeClaimedMap: { 135: true, 136: true },
    onSend: (cmd) => {
      if (cmd === "fight_startareaarena") {
        arenaWrites++;
        throw new Error("请求超时: fight_startareaarena");
      }
      return undefined;
    },
  });
  await assert.rejects(() => hTimeout.run(), /竞技场挑战结果待核验/);
  assert.equal(arenaWrites, 1);
  assert.ok([...hTimeout.storage.map.keys()].some((k) => k.endsWith(":arena")));
  await assert.rejects(() => hTimeout.run(), /上次竞技场挑战结果待核验/);
  assert.equal(arenaWrites, 1);

  hTimeout.s.arena = 1;
  hTimeout.s.complete[261211102] = 1;
  await hTimeout.run();
  assert.equal(hTimeout.s.taskClaimed[261211102], true);
  assert.equal(arenaWrites, 1);
});

test("18-20. 通行证奖励：全领不发、仅免费不买付费、回包与rewardClaimed回读不一致标记待核验", async () => {
  // 18. 无已领任务不发
  const hNone = createScenario({
    signed: true, freeClaimed: true, lotteryNum: 0, arena: 1,
    complete: { 261211101: 0, 261211102: 0, 261211103: 0, 261211104: 0, 261211105: 0, 261211142: 0 },
    taskClaimed: { 261211101: false, 261211102: true },
  });
  await hNone.run();
  assert.equal(hNone.s.purchased, false);

  // 19. 3500020 经独立回读确认后按正常跳过处理
  const hAlready = createScenario({
    signed: true, freeClaimed: true, lotteryNum: 11, arena: 1,
    cumulativeClaimedMap: { 135: true, 136: true },
    rewardClaimed: { 1331: 1, 1332: 1, 1333: 1 },
    passClaimedOnServer: true,
  });
  await hAlready.run();
  assert.equal(hAlready.getStatus().status, "completed");

  // 20. 回执和领取表冲突，保留未决，二次运行不发写请求
  const hMismatch = createScenario({
    signed: true, freeClaimed: true, lotteryNum: 11, arena: 1,
    cumulativeClaimedMap: { 135: true, 136: true },
    onSend: (cmd) => {
      if (cmd === "activity_warorderrewardclaim") {
        return { code: 0, reward: [{ type: 3, itemId: TICKET, value: 7 }] };
      }
      return undefined;
    },
  });
  await assert.rejects(hMismatch.run(), /不一致/);
  await assert.rejects(hMismatch.run(), /上次通行证/);
  assert.equal(hMismatch.calls.filter(([cmd]) => cmd === "activity_warorderrewardclaim").length, 1);
});

test("21-23. 签到/免费商品/抽奖超时回读恢复与保留未决，绝不盲目重发", async () => {
  // 21a. 签到超时但回读已签 → 清除未决并继续
  const hSignOk = createScenario({
    signed: false, freeClaimed: true, lotteryNum: 11, arena: 1,
    cumulativeClaimedMap: { 135: true, 136: true },
    onSend: (cmd, _, s) => {
      if (cmd === "activity_claimsignreward") {
        s.signed = true;
        throw new Error("timeout");
      }
      return undefined;
    },
  });
  await hSignOk.run();
  assert.ok(![...hSignOk.storage.map.keys()].some((k) => k.endsWith(":sign")));

  // 21b. 签到超时且回读未确认 → 保留未决
  const hSignPending = createScenario({
    signed: false,
    onSend: (cmd) => {
      if (cmd === "activity_claimsignreward") throw new Error("timeout");
      return undefined;
    },
  });
  await assert.rejects(() => hSignPending.run(), /签到结果待核验/);
  assert.ok([...hSignPending.storage.map.keys()].some((k) => k.endsWith(":sign")));

  // 22. 免费商品超时且回读未确认 → 保留未决不重发
  let freeWrites = 0;
  const hFreePending = createScenario({
    signed: true, freeClaimed: false,
    onSend: (cmd) => {
      if (cmd === "activity_commonbuygoods") {
        freeWrites++;
        throw new Error("timeout");
      }
      return undefined;
    },
  });
  await assert.rejects(() => hFreePending.run(), /免费道具领取结果待核验/);
  await assert.rejects(() => hFreePending.run(), /上次免费道具领取结果待核验/);
  assert.equal(freeWrites, 1);

  // 23. 抽奖超时且回读未确认 → 保留未决，二次运行不重发；服务器落账后清除未决
  let drawWrites = 0;
  const hDrawPending = createScenario({
    signed: true, freeClaimed: true, tickets: 10, arena: 1,
    onSend: (cmd) => {
      if (cmd === "activity_lottery") {
        drawWrites++;
        throw new Error("timeout");
      }
      return undefined;
    },
  });
  await assert.rejects(() => hDrawPending.run(), /祈愿（times=10）结果待核验/);
  assert.equal(drawWrites, 1);
  await assert.rejects(() => hDrawPending.run(), /上次祈愿（times=10）结果待核验/);
  assert.equal(drawWrites, 1);
});

test("24-26. roleId 不匹配、非法字段、storage 不可用、Web Locks 不可用、用户停止：零危险写请求", async () => {
  // 24. roleId 不匹配
  const hMismatch = createScenario({ roleId: 900501 });
  await assert.rejects(() => hMismatch.run({ expectedRole: 900502 }), /账号不匹配/);
  assert.equal(hMismatch.calls.filter(([c]) => WRITE_CMDS.has(c)).length, 0);

  // 25. 非法 dailyTime / taskClaimed / items
  const hBadDay = createScenario({ dailyTime: DAILY_TIME - 86400 });
  await assert.rejects(() => hBadDay.run(), /服务器日/);
  assert.equal(hBadDay.calls.filter(([c]) => WRITE_CMDS.has(c)).length, 0);

  const hBadItems = createScenario({
    onSend: (cmd) => (cmd === "role_getroleinfo" ? { role: { roleId: 900501, items: null } } : undefined),
  });
  await assert.rejects(() => hBadItems.run(), /角色背包未确认/);

  const hBadTaskClaimed = createScenario({
    signed: true, freeClaimed: true, lotteryNum: 11, arena: 1,
    cumulativeClaimedMap: { 135: true, 136: true },
    taskClaimed: { 261211142: "yes" },
  });
  await assert.rejects(() => hBadTaskClaimed.run(), /taskClaimed 类型异常/);

  // 26. storage 不可用 / 用户停止 / Web Locks 不可用
  const hNoStorage = createScenario();
  await assert.rejects(() => hNoStorage.run({ storage: null }), /存储不可用/);

  const hStopped = createScenario();
  await assert.rejects(() => hStopped.run({ stopped: () => true }), /用户已停止/);
  assert.equal(hStopped.calls.length, 0);

  let errMsg = "";
  const noLockRes = await batchDragonTreasure({
    selectedTokens: { value: ["a"] },
    isBusy: () => false,
    locks: {},
    storage: createStorage(),
    message: { error: (m) => { errMsg = m; }, warning: () => {} },
  });
  assert.deepEqual(noLockRes, []);
  assert.match(errMsg, /跨标签互斥/);
});

test("27. 多账号执行：账号间状态隔离、单账号步骤顺序正确、连接与 lease 在 finally 释放", async () => {
  const storage = createStorage();
  const h1 = createScenario({ roleId: 900501, storage });
  const h2 = createScenario({ roleId: 900502, storage, signed: true, freeClaimed: true, lotteryNum: 11, arena: 1, cumulativeClaimedMap: { 135: true, 136: true } });
  const closed = [];
  let leaseReleased = 0;
  const rows = await batchDragonTreasure({
    selectedTokens: { value: ["acc1", "acc2", "acc1"] }, // 含重复，需去重
    tokens: { value: [{ id: "acc1", name: "测试1", roleId: 900501 }, { id: "acc2", name: "测试2", roleId: 900502 }] },
    tokenStatus: { value: {} },
    isRunning: { value: false },
    shouldStop: { value: false },
    currentRunningTokenId: { value: null },
    isBusy: () => false,
    locks: { request: async (name, opts, fn) => { assert.equal(name, "xyzw-dragon-treasure"); return fn({}); } },
    storage,
    message: { error: assert.fail, warning: assert.fail },
    addLog: () => {},
    acquireLease: async () => "lease-1",
    releaseLease: async () => { leaseReleased++; },
    openReadOnly: async () => {},
    closeReadOnly: async (id) => { closed.push(id); },
    runDragonTreasure: (options) => (options.expectedRole === 900501 ? h1.run({ ...options, send: h1.send }) : h2.run({ ...options, send: h2.send })),
    tokenStore: { sendMessageWithPromise: async () => ({}) },
  });
  assert.deepEqual(rows.map((r) => [r.tokenId, r.status]), [["acc1", "completed"], ["acc2", "completed"]]);
  assert.deepEqual(closed, ["acc1", "acc2"]);
  assert.equal(leaseReleased, 1);
  assert.equal(h1.s.lotteryNum, 10);
  assert.equal(h2.calls.filter(([c]) => c === "activity_lottery").length, 0);
});

test("28-29. 手动入口与自建定时入口共用唯一执行器；旧定时 key batchPhoenixPrayer 兼容且 UI 仅显示一个巧龙寻宝选项", async () => {
  assert.equal(batchPhoenixPrayer, batchDragonTreasure);
  const dragonTasks = availableTasks.filter((t) => t.label === "巧龙寻宝" || t.value === "batchPhoenixPrayer");
  assert.equal(dragonTasks.length, 1);
  assert.deepEqual(dragonTasks[0], { label: "巧龙寻宝", value: "batchPhoenixPrayer" });
  assert.equal(availableTasks.some((t) => /凤仪祈愿/.test(t.label)), false);

  const vue = readFileSync(new URL("../src/views/BatchDailyTasks.vue", import.meta.url), "utf8");
  assert.equal((vue.match(/>巧龙寻宝<\/n-button>/g) || []).length, 1);
  assert.equal(vue.includes("凤仪祈愿"), false);
  const match = vue.match(/const handleDragonTreasure = async \(\) => \{([\s\S]*?)\n\};/);
  assert.ok(match, "BatchDailyTasks.vue 应包含 handleDragonTreasure");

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
    locks: { request: async (_n, _o, fn) => fn({}) },
    openReadOnly: async () => {},
    closeReadOnly: async () => {},
    factories: {
      batchDragonTreasure: async () => { scheduledCalls++; return []; },
    },
  });
  await adapters.batchPhoenixPrayer();
  assert.equal(scheduledCalls, 1);
});

test("30-31. 不再触发旧凤仪活动 ID/商品；WebSocket 已注册 activity_commonbuygoods；不影响日常链与自动周计划", async () => {
  const h = createScenario();
  await h.run();
  const rawCalls = JSON.stringify(h.calls);
  assert.doesNotMatch(rawCalls, /2611131|2611135|2611133|5295|activity_exchange/);

  const { registerHooks } = await import("node:module");
  const hook = registerHooks({
    resolve(id, ctx, next) {
      if (id === "@/stores/cache" || id.endsWith("/logger.js")) {
        const code = "export const $CacheManager={};export const wsLogger={};export const gameLogger={}";
        return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };
      }
      return next(id, ctx);
    },
  });
  try {
    const { CommandRegistry, registerDefaultCommands, XyzwWebSocketClient } = await import("../src/utils/xyzwWebSocket.js");
    const reg = new CommandRegistry();
    registerDefaultCommands(reg);
    assert.deepEqual(reg.build("activity_commonbuygoods", 0, 21, { goodsId: 26121141 }).body, { goodsId: 26121141 });
    assert.deepEqual(reg.build("activity_warorderget", 0, 22, { actId: 2612111 }).body, { actId: 2612111 });

    // syncrewardresp 严格按 resp 序号匹配
    const client = Object.create(XyzwWebSocketClient.prototype);
    let resolved = false;
    client.promises = { 21: { originalCmd: "activity_commonbuygoods", resolve: () => { resolved = true; } } };
    client._handlePromiseResponse({ cmd: "syncrewardresp", resp: 20, code: 0, rawData: {} });
    assert.equal(resolved, false);
    client._handlePromiseResponse({ cmd: "syncrewardresp", resp: 21, code: 0, rawData: {} });
    assert.equal(resolved, true);
  } finally {
    hook.deregister();
  }

  // 确认未污染普通日常链和自动周计划
  const dailyRunner = readFileSync(new URL("../src/utils/dailyTaskRunner.js", import.meta.url), "utf8");
  const weeklyPlan = readFileSync(new URL("../src/utils/autoSchedule/weeklyPlan.js", import.meta.url), "utf8");
  assert.doesNotMatch(dailyRunner, /dragonTreasure|batchDragonTreasure|2612111/);
  assert.doesNotMatch(weeklyPlan, /dragonTreasure|batchDragonTreasure|2612111/);
});

// 12 月 12 日观测到三份同形快照。仅使用与本期相关的数值，收发时序由离线模型构造。
function secondDay(opts = {}) {
  return createScenario({
    dailyTime: D2, signed: true, freeClaimed: true, arena: 6, today: 0,
    lotteryNum: 11, tickets: 11, signTickets: 0, cumulativeClaimedMap: { 135: true, 136: true },
    taskClaimed: { 261211101: true, 261211102: true, 261211142: true },
    rewardClaimed: { 1331: 1, 1332: 1, 1333: 1, 1334: 1 },
    passClaimedOnServer: true, ...opts,
  });
}
const draws = h => h.calls.filter(([cmd]) => cmd === "activity_lottery").map(([, body]) => body.times);
const writes = h => h.calls.filter(([cmd]) => WRITE_CMDS.has(cmd));

test("旧版已领登录/竞技场和通行证，累计 10 或 11 仍需补今日十连，同日复跑没有写请求", async () => {
  for (const total of [10, 11]) {
    const h = secondDay({ lotteryNum: total, tickets: total === 10 ? 12 : 11 });
    const summary = await h.run();
    assert.deepEqual(draws(h), [10]);
    assert.equal(h.s.lotteryNum, total + 10);
    assert.match(summary, /今日祈愿：0 → 10\/10/);
    assert.equal(h.s.tickets, total === 10 ? 4 : 3); // 已计 20 抽进度返券
    assert.deepEqual(h.calls.filter(([c]) => c === "activity_warordertaskclaim").map(([, b]) => b.missionId), DAILY_DRAWS);
    assert.equal(writes(h).some(([cmd]) => ["activity_commonbuygoods", "fight_startareaarena", "activity_claimsignreward"].includes(cmd)), false);
    const n = writes(h).length;
    await h.run();
    assert.equal(writes(h).length, n);
  }
});

test("第二天余 9 券，签到不给券，已完成的两个任务和免费通行证先补 2 券，再十连", async () => {
  const h = secondDay({
    tickets: 9, signed: false, taskClaimed: { 261211142: true },
    rewardClaimed: { 1331: 1, 1332: 1, 1333: 1 },
    onSend(cmd, body, s) {
      if (cmd === "activity_warorderrewardclaim" && !s.rewardClaimed[1334]) {
        assert.equal(s.taskClaimed[261211101] && s.taskClaimed[261211102], true);
        s.tickets += 2;
        s.rewardClaimed[1334] = 1;
        return { reward: [{ type: 3, itemId: TICKET, value: 2 }] };
      }
    },
  });
  await h.run();
  assert.deepEqual(draws(h), [10]);
  assert.equal(h.s.tickets, 3); // 已计 20 抽进度返券
  assert.equal(h.s.lotteryNum, 21);
  assert.equal(h.s.complete[261211105], 10);
  assert.equal(h.calls.some(([c]) => c === "fight_startareaarena" || c === "activity_commonbuygoods"), false);
  const count = writes(h).length;
  await h.run();
  assert.equal(writes(h).length, count);
});

test("手动已抽 6 仅补 4 次，已抽满或超额不再扣券，券不足只用实际到账的券", async () => {
  for (const [today, tickets, count] of [[6, 20, 4], [10, 20, 0], [11, 12, 0], [0, 9, 10], [6, 0, 0]]) {
    const h = secondDay({ today, tickets, lotteryNum: 11 + today });
    await h.run();
    assert.deepEqual(draws(h), Array(count).fill(1));
    assert.equal(h.s.tickets, tickets - count + (11 + today + count >= 20 ? 2 : 0));
    assert.equal(h.s.complete[261211105], today + count);
    if (today + count < 10)
      assert.equal(h.s.taskClaimed[261211105], false);
  }
});

test("计数缺失、互斥、非法或一次独立查询抹掉累计时，任何抽奖请求都不能发出", async () => {
  for (const complete of [{ 261211105: undefined }, { 261211103: null }, { 261211104: 1 }, { 261211142: 0 }, { 261211142: undefined }]) {
    const h = secondDay({ complete });
    await assert.rejects(h.run(), /今日祈愿|不一致/);
    assert.deepEqual(writes(h), []);
  }
  let queries = 0;
  const missing = secondDay({
    onSend: cmd => cmd === "activity_getlotteryinfo" && ++queries > 1 ? { lotteryInfo: {} } : undefined,
  });
  await assert.rejects(missing.run(), /不一致/);
  assert.deepEqual(draws(missing), []);
  const conflict = secondDay({ taskClaimed: { 261211105: true } });
  await assert.rejects(conflict.run(), /已有抽奖任务/);
  assert.deepEqual(writes(conflict), []);
});

test("同日刷新后拒绝进度回退，昨日十连未决须核对库存和累计后才能解除", async () => {
  const done = secondDay();
  await done.run();
  const rollback = secondDay({ storage: done.storage });
  await assert.rejects(rollback.run(), /进度与已确认/);
  assert.deepEqual(writes(rollback), []);
  const key = "xyzw_dragon_treasure_2612111:900501:day:261211:draw:10";
  for (const [total, tickets] of [[11, 1], [21, 11], [22, 1]]) {
    const storage = createStorage({ [key]: JSON.stringify({ size: 10, beforeTotal: 11, beforeFrag: 11, beforeTickets: 11 }) });
    const pending = secondDay({ storage, lotteryNum: total, tickets });
    await assert.rejects(pending.run(), /上次祈愿/);
    assert.deepEqual(writes(pending), []);
    assert.ok(storage.getItem(key));
  }
  const resolved = secondDay({
    storage: createStorage({ [key]: JSON.stringify({ size: 10, beforeDaily: 0, beforeTotal: 1, beforeFrag: 1, beforeTickets: 10 }) }),
    tickets: 0,
  });
  await resolved.run();
  assert.equal(resolved.storage.getItem(key), null);
  assert.deepEqual(draws(resolved), []);
});

test("十连超时真实落账只发一次，回读扣券不符或用户停止则保留意图，不重放", async () => {
  for (const action of ["timeout", "stock", "stop"]) {
    let stopped = false;
    const h = secondDay({
      onSend(cmd, body, state) {
        if (cmd !== "activity_lottery") return;
        if (action === "stop") {
          stopped = true;
          return;
        }
        state.lotteryNum += body.times;
        state.fragProgress += body.times;
        for (const id of [...DAILY_DRAWS, 261211142]) state.complete[id] += body.times;
        if (action === "stock") return { lotteryInfo: { lotteryNum: state.lotteryNum } };
        state.tickets -= body.times;
        throw new Error("timeout");
      },
    });
    if (action === "timeout") {
      await h.run();
    } else {
      await assert.rejects(h.run({ stopped: () => stopped }), /用户已停止|结果待核验/);
      assert.ok([...h.storage.map.keys()].some(k => k.endsWith(":draw:10")));
      if (action === "stock") {
        await assert.rejects(h.run(), /上次祈愿/);
        h.s.tickets -= 10;
      }
    }
    await h.run();
    assert.deepEqual(draws(h), [10]);
    assert.equal(h.s.tickets, 3); // 已计 20 抽进度返券
    assert.ok(![...h.storage.map.keys()].some(k => k.endsWith(":draw:10")));
  }
});

test("同一批每日任务跨日可再领通行证，通行证返回 3500020 但领取表回退仍停止", async () => {
  const storage = createStorage();
  const h = createScenario({ storage });
  await h.run();
  const d2 = secondDay({ storage, taskClaimed: { 261211142: true }, lotteryNum: 10, tickets: 10 });
  await d2.run();
  assert.equal(d2.calls.filter(([c]) => c === "activity_warorderrewardclaim").length, 1);
  assert.deepEqual(draws(d2), [10]);
  const lost = secondDay({
    onSend(cmd, _, state) {
      if (cmd === "activity_warorderrewardclaim") {
        state.rewardClaimed = {};
        throw Object.assign(new Error("3500020"), { code: 3500020, requestCmd: cmd });
      }
    },
  });
  await assert.rejects(lost.run(), /不一致/);
  await assert.rejects(lost.run(), /上次通行证/);
  assert.equal(lost.calls.filter(([c]) => c === "activity_warorderrewardclaim").length, 1);
});

test("签到或礼包只有回执、没有独立落账，复跑只核验。礼包写前已停止不留虚假未决", async () => {
  for (const name of ["activity_claimsignreward", "activity_commonbuygoods"]) {
    const h = createScenario({
      signed: name === "activity_commonbuygoods",
      onSend: cmd => cmd === name ? {
        activity: { commonActivityInfo: { [SIGN]: { record: { 1: fixture.signTimestamp } } } },
        reward: fixture.observedFirstRun.freeGoodsReward,
      } : undefined,
    });
    await assert.rejects(h.run(), /待核验/);
    await assert.rejects(h.run(), /待核验/);
    assert.equal(writes(h).length, 1);
    assert.equal(writes(h)[0][0], name);
  }
  let reads = 0;
  const h = createScenario({ signed: true, onSend(cmd) { if (cmd === "role_getroleinfo") reads++; } });
  await assert.rejects(h.run({ stopped: () => reads >= 2 }), /已停止/);
  assert.equal(writes(h).length, 0);
  assert.equal([...h.storage.map.keys()].some(k => k.endsWith(":freeGoods")), false);
});

test("只在前六天补当日额度，末日不自动清券或兑换，过期活动零写", async () => {
  for (let i = 1; i <= 8; i++) {
    const h = secondDay({ dailyTime: DAILY_TIME + (i - 1) * 86400, tickets: 68, lotteryNum: (i - 1) * 10,
      cumulativeClaimedMap: i === 1 ? {} : { 135: true, 136: true },
      taskClaimed: { 261211142: i > 1, 261211101: true, 261211102: true } });
    await h.run();
    assert.deepEqual(draws(h), i <= 6 ? [10] : []);
    assert.ok(!h.calls.some(([c]) => c === "activity_exchange"));
    if (i === 8) assert.deepEqual(writes(h), []);
  }
});

test("次日旧流程实服投影叠加 20 抽新奖励模拟，逐笔核对两次通行证、写入顺序和复跑", async () => {
  const sample = JSON.parse(readFileSync(new URL("./fixtures/dragon-treasure-day2-20261212.json", import.meta.url), "utf8"));
  const { before, afterEarlyClaims, after } = sample;
  let passCount = 0;
  const h = secondDay({
    dailyTime: before.day, tickets: before.tickets, lotteryNum: before.total,
    today: before.daily[0], signed: false, rewardClaimed: before.pass,
    taskClaimed: Object.fromEntries(before.claimed.map(id => [id, true])),
    includeUnknownPeriod: true,
    onSend(cmd, body, s) {
      if (cmd === "activity_lottery") {
        assert.equal(s.tickets, afterEarlyClaims.tickets);
        assert.equal(s.lotteryNum, afterEarlyClaims.total);
      }
      if (cmd === "activity_warorderrewardclaim") {
        const reward = sample.passReward[passCount++];
        s.rewardClaimed = structuredClone(passCount === 1 ? afterEarlyClaims.pass : after.pass);
        s.tickets += reward.find(item => item.itemId === TICKET).value;
        return { reward };
      }
    },
  });
  const detail = await h.run();
  const expected = structuredClone(sample.writes);
  expected.splice(5, 0,
    { cmd: "activity_claimlotterycumulative", body: { id: 137 } },
    { cmd: "activity_claimlotterycumulative", body: { id: 138 } },
    { cmd: "activity_warordertaskclaim", body: { actId: PASS, missionId: 261211143 } },
  );
  assert.deepEqual(writes(h).map(([cmd, body]) => ({ cmd, body })), expected);
  assert.deepEqual(DAILY_DRAWS.map(id => h.s.complete[id]), after.daily);
  assert.deepEqual(Object.keys(h.s.taskClaimed).filter(id => h.s.taskClaimed[id]), [...after.claimed, "261211143"]);
  assert.equal(h.s.complete[261211142], after.period);
  assert.equal(h.s.fragProgress, after.frag);
  assert.equal(h.s.lotteryNum, after.total);
  assert.equal(h.s.tickets, after.tickets + 2);
  assert.match(detail, /余 5299×6/);
  assert.doesNotMatch(detail, /已完成周期祈愿目标|未继续消费/);
  const n = writes(h).length;
  await h.run();
  assert.equal(writes(h).length - n, sample.repeatBusinessWrites);
});

test("计数为正而 fragProgress 缺失、已领累计档位消失或抽前跨日，禁止继续写入", async () => {
  const noFrag = secondDay({ onSend: cmd => cmd === "activity_getlotteryinfo" ? { lotteryInfo: { lotteryNum: 11 } } : undefined });
  await assert.rejects(noFrag.run(), /fragProgress/);
  assert.deepEqual(writes(noFrag), []);
  let reads = 0;
  const missing = secondDay({
    onSend: cmd => cmd === "activity_getlotteryinfo" && ++reads === 2 ? { lotteryInfo: { lotteryNum: 11, fragProgress: 11 } } : undefined,
  });
  await assert.rejects(missing.run(), /已领档位/);
  assert.deepEqual(writes(missing), []);
  let clock = D2 * 1000 + 12000;
  const late = secondDay({ onSend(cmd) { if (cmd === "activity_getlotteryinfo") clock += 86400000; } });
  await assert.rejects(late.run({ now: () => clock }), /跨服务器活动日/);
  assert.deepEqual(writes(late), []);
});

test("竞技场进度未知、付费战令标志或其他活动的同名商品，均不触发相应操作", async () => {
  const h = secondDay({
    taskClaimed: { 261211142: true }, complete: { 261211102: undefined }, freeRecordMissing: true,
    onSend(cmd, body, s) {
      s.purchased = true;
      if (cmd === "activity_get") {
        return { activity: {
          warOrderActivityInfo: { [PASS]: {} },
          commonActivityInfo: { [SIGN]: { record: { 2: D2 + 10 } }, 123: { record: { [FREE_GOODS]: 0 } } },
        } };
      }
    },
  });
  await h.run();
  assert.deepEqual(draws(h), [10]);
  assert.ok(!writes(h).some(([cmd]) => ["activity_commonbuygoods", "activity_warorderrewardclaim", "fight_startareaarena"].includes(cmd)));
  assert.ok(!h.calls.some(([cmd]) => cmd.startsWith("arena_") || cmd === "fight_startlevel"));
});


const sample20 = JSON.parse(readFileSync(new URL("./fixtures/dragon-treasure-20-20261212.json", import.meta.url), "utf8"));
const at20 = sample20.before;
const claimedDaily = { 261211101: true, 261211102: true, 261211103: true, 261211104: true, 261211105: true, 261211142: true };
const periodPrefix = "xyzw_dragon_treasure_2612111:900501:period:";
const cmdTask = "activity_warordertaskclaim";
const cmdTier = "activity_claimlotterycumulative";
const cmdPass = "activity_warorderrewardclaim";

// 每个场景独立模拟自己的任务和档位。新档位的响应奖励数量只用于校验资金流。
function rewardCase({ total = 20, today = 10, tickets = 5, extra = {}, claimed = {}, complete = {}, onSend, ...opts } = {}) {
  const allProgress = Object.fromEntries(Object.keys(at20.war.complete).filter(k => Number(k) >= 261211142).map(k => [k, total]));
  const h = secondDay({
    today, lotteryNum: total, tickets, complete: { ...allProgress, ...complete },
    taskClaimed: { ...claimedDaily, ...claimed },
    cumulativeClaimedMap: { ...at20.lottery.cumulativeClaimedMap, ...extra },
    ...opts,
    async onSend(cmd, body, s) {
      const r = await onSend?.(cmd, body, s);
      if (r !== undefined) return r;
      if (cmd === cmdTier) {
        assert.equal(s.cumulativeClaimedMap[body.id] === true, false);
        assert.ok(tiers20.includes(body.id));
        assert.ok(s.lotteryNum >= 20);
        s.cumulativeClaimedMap[body.id] = true;
        s.tickets++;
        return { lotteryInfo: { lotteryNum: 0, fragProgress: 0, cumulativeClaimedMap: { [body.id]: true } } };
      }
      if (cmd === "activity_lottery") {
        for (const key of Object.keys(allProgress)) {
          if (Number(key) > 261211142) s.complete[key] += body.times;
        }
      }
      if (cmd === cmdPass) {
        s.rewardClaimed[1335] = 1;
        s.tickets += 3;
        return { reward: [{ type: 3, itemId: TICKET, value: 3 }] };
      }
    },
  });
  h.storage.setItem(periodPrefix + "passRevision", JSON.stringify(["261212", Object.keys(h.s.taskClaimed).filter(k => h.s.taskClaimed[k]).sort()]));
  return h;
}

const tiers20 = [137, 138];
const mission20 = 261211143;

test("累计恰好 20 抽，手动领取前后两轮独立快照仅增加 143 和两个进度档，其他 16 项同为 20", () => {
  const after = sample20.after;
  const changed = (before, next) => Object.keys(next).filter(id => next[id] === true && before[id] !== true).map(Number);
  for (const state of [at20, after]) {
    assert.equal(state.lottery.lotteryNum, 20);
    assert.equal(state.lottery.fragProgress, 20);
    assert.deepEqual(DAILY_DRAWS.map(id => state.war.complete[id]), [9, 9, 9]);
    for (let id = 261211142; id <= 261211159; id++) assert.equal(state.war.complete[id], 20);
  }
  assert.deepEqual(changed(at20.war.taskClaimed, after.war.taskClaimed), [mission20]);
  assert.deepEqual(changed(at20.lottery.cumulativeClaimedMap, after.lottery.cumulativeClaimedMap), tiers20);
  assert.deepEqual(DRAGON_TREASURE_CONFIG.cumulative20Ids, tiers20);
  assert.equal(DRAGON_TREASURE_CONFIG.period20MissionId, mission20);
  assert.equal(after.tickets - at20.tickets, 2);
  assert.equal(after.points - at20.points, 800);
  assert.deepEqual(after.war.rewardClaimed, at20.war.rewardClaimed);
});

test("同日累计 20 已完成 5 项，逐笔补领进度、周期和新增免费通行证，复跑零业务写入", async () => {
  const h = rewardCase();
  const summary = await h.run();
  assert.deepEqual(writes(h), [
    ...tiers20.map(id => [cmdTier, { id }]),
    [cmdTask, { actId: PASS, missionId: mission20 }],
    [cmdPass, { actId: PASS }],
  ]);
  assert.deepEqual(draws(h), []);
  assert.equal(h.s.tickets, 5 + tiers20.length + 3);
  assert.equal(h.s.lotteryNum, 20);
  assert.ok(summary.includes("累计奖励：+" + tiers20.length));
  assert.match(summary, /今日祈愿：10 → 10\/10/);
  assert.ok(h.logs.some(msg => msg.includes("20 抽") && msg.includes(String(mission20))));
  assert.equal(h.getStatus().warnings.some(w => w.includes(String(mission20))), false);
  for (const [index, [cmd]] of h.calls.entries()) {
    if (cmd === cmdTier || cmd === cmdTask)
      assert.equal(h.calls[index + 1][0], cmd === cmdTier ? "activity_getlotteryinfo" : "activity_warorderget");
  }
  const before = writes(h);
  await h.run();
  assert.deepEqual(writes(h), before);
});

test("累计 10→20 当次到账并留券，累计 21 只补缺失档，累计 19 不提前发任何新领取", async () => {
  const h = rewardCase({ total: 10, tickets: 10, today: 0, claimed: Object.fromEntries(DAILY_DRAWS.map(id => [id, false])) });
  await h.run();
  assert.deepEqual(draws(h), [10]);
  assert.equal(h.s.lotteryNum, 20);
  assert.deepEqual(writes(h).filter(([cmd]) => cmd === cmdTask).map(([, b]) => b.missionId), [mission20, ...DAILY_DRAWS]);
  assert.equal(h.s.tickets, tiers20.length + 3);
  const partial = rewardCase({ total: 21, extra: { [tiers20[0]]: true }, claimed: { [mission20]: true } });
  await partial.run();
  assert.deepEqual(writes(partial), tiers20.slice(1).map(id => [cmdTier, { id }]));
  const low = rewardCase({ total: 19 });
  await low.run();
  assert.deepEqual(writes(low), []);
});

test("累计档与周期任务相互独立。新任务缺进度或进度冲突时只核对累计档，不尝试未确认任务", async () => {
  for (const value of [undefined, 19, 21, "20", null]) {
    const h = rewardCase({ complete: { [mission20]: value } });
    await h.run();
    assert.deepEqual(writes(h), tiers20.map(id => [cmdTier, { id }]));
    assert.ok(h.getStatus().warnings.some(w => w.includes(String(mission20))));
  }
  const h = rewardCase({ extra: Object.fromEntries(tiers20.map(id => [id, true])) });
  await h.run();
  assert.deepEqual(writes(h).map(([c]) => c), [cmdTask, cmdPass]);
});

test("新档位写前落盘并独立核销。超时未确认保留周期未决，隔日或刷新不能绕过", async () => {
  for (const [cmd, suffix, id] of [[cmdTier, "cumulative:", tiers20[0]], [cmdTask, "task:", mission20]]) {
    const extra = cmd === cmdTask ? Object.fromEntries(tiers20.map(k => [k, true])) : {};
    const key = periodPrefix + suffix + id;
    let seen = false;
    const h = rewardCase({ extra, onSend(name) {
      if (name === cmd) {
        seen = Boolean(h.storage.getItem(key));
        throw new Error("模拟超时");
      }
    } });
    await assert.rejects(h.run(), /待核验|未确认/);
    assert.equal(seen, true);
    assert.ok(h.storage.getItem(key));
    await assert.rejects(h.run(), /上次/);
    h.s.dailyTime += 86400;
    for (const k of DAILY_DRAWS) {
      h.s.complete[k] = 0;
      h.s.taskClaimed[k] = false;
    }
    await assert.rejects(h.run(), /上次/);
    assert.equal(writes(h).length, 1);
  }
});

test("新档超时已经到账则读回确认。错误进度、用错角色、已停止时无法发出重复领取", async () => {
  const h = rewardCase({ onSend(cmd, body, s) {
    if (cmd === cmdTier) s.cumulativeClaimedMap[body.id] = true;
    else if (cmd === cmdTask) s.taskClaimed[body.missionId] = true;
    else return;
    throw new Error("模拟回执丢失");
  } });
  await h.run();
  await h.run();
  assert.equal(writes(h).length, tiers20.length + 2);
  assert.deepEqual(draws(h), []);
  const wrong = rewardCase();
  await assert.rejects(wrong.run({ expectedRole: 999999 }), /所选账号/);
  await assert.rejects(wrong.run({ stopped: () => true }), /用户已停止/);
  assert.deepEqual(writes(wrong), []);
  const broken = rewardCase({ complete: { 261211142: 19 } });
  await assert.rejects(broken.run(), /不一致/);
  assert.deepEqual(writes(broken), []);
});

test("20 抽周期和进度档已领标记回退，或写入前无法保存，停止且不发请求", async () => {
  let warReads = 0;
  const dropped = rewardCase({
    claimed: { [mission20]: true },
    onSend(cmd, body, s) {
      if (cmd === "activity_warorderget" && ++warReads === 2)
        delete s.taskClaimed[mission20];
    },
  });
  await assert.rejects(dropped.run(), /领取记录回退/);
  assert.deepEqual(writes(dropped), []);
  let reads = 0;
  const lostTier = rewardCase({
    extra: { 137: true },
    onSend(cmd, body, s) {
      if (cmd === "activity_getlotteryinfo" && ++reads === 2) delete s.cumulativeClaimedMap[137];
    },
  });
  await assert.rejects(lostTier.run(), /已领档位/);
  assert.deepEqual(writes(lostTier), []);
  for (const key of ["cumulative:137", "task:261211143"]) {
    const h = rewardCase({ extra: key.startsWith("task") ? { 137: true, 138: true } : {} });
    const save = h.storage.setItem;
    h.storage.setItem = (k, v) => { if (k !== periodPrefix + key) save(k, v); };
    await assert.rejects(h.run(), /未决记录保存失败/);
    assert.deepEqual(writes(h), []);
  }
});

test("同角色结算迟到后只核销旧未决，领取剩下的奖励。其他角色的周期记录保持不动", async () => {
  const h = rewardCase({ extra: { 137: true }, claimed: { [mission20]: true } });
  const keys = ["cumulative:137", "task:261211143"];
  const other = periodPrefix.replace("900501", "900502");
  for (const key of keys) {
    const record = key.startsWith("task") ? { actId: PASS, missionId: mission20 } : { id: 137, totalBefore: 20 };
    for (const prefix of [periodPrefix, other]) h.storage.setItem(prefix + key, JSON.stringify(record));
  }
  await h.run();
  assert.deepEqual(writes(h), [[cmdTier, { id: 138 }]]);
  for (const key of keys) {
    assert.equal(h.storage.getItem(periodPrefix + key), null);
    assert.ok(h.storage.getItem(other + key));
  }
});

test("次日实服补领投影逐笔重放，137/138 只给增量，确认 143 和通行证 1336，重跑只读", async () => {
  const sample = sample20.automated;
  const { before, after } = sample;
  let i = 0;
  let points = before.points;
  const h = rewardCase({
    total: before.total, today: before.daily[0], tickets: before.tickets,
    extra: before.cum, taskClaimed: Object.fromEntries(before.claimed.map(key => [key, true])),
    rewardClaimed: before.pass,
    onSend(cmd, body, s) {
      if (!WRITE_CMDS.has(cmd)) return;
      const event = sample.writes[i++];
      assert.equal(cmd, event.cmd);
      assert.deepEqual(body, event.body);
      for (const item of event.reward) {
        if (item.itemId === TICKET) s.tickets += item.value;
        if (item.itemId === 5298) points += item.value;
      }
      if (cmd === cmdTier) {
        Object.assign(s.cumulativeClaimedMap, event.incrementalClaimed);
        return { reward: event.reward, lotteryInfo: { cumulativeClaimedMap: event.incrementalClaimed } };
      }
      if (cmd === cmdTask) {
        s.taskClaimed[body.missionId] = event.periodClaimed;
        return { reward: event.reward, activity: { warOrderActivityInfo: { [PASS]: { taskClaimed: { [body.missionId]: event.periodClaimed } } } } };
      }
      if (cmd === cmdPass) {
        s.rewardClaimed = structuredClone(after.pass);
        return { reward: event.reward };
      }
      assert.fail("出现了非领奖写入");
    },
  });
  const result = await h.run();
  assert.match(result, /今日祈愿：10 → 10\/10/);
  assert.match(result, /累计祈愿：21 → 21 抽/);
  assert.match(result, /余 5299×8/);
  assert.equal(h.s.tickets, after.tickets);
  assert.equal(h.s.lotteryNum, after.total);
  assert.equal(points, after.points);
  assert.deepEqual(h.s.cumulativeClaimedMap, after.cum);
  assert.deepEqual(h.s.rewardClaimed, after.pass);
  assert.deepEqual(Object.keys(h.s.taskClaimed).filter(id => h.s.taskClaimed[id]), after.claimed);
  assert.deepEqual(writes(h), sample.writes.map(({ cmd, body }) => [cmd, body]));
  const n = writes(h).length;
  await h.run();
  assert.equal(writes(h).length - n, sample.repeatBusinessWrites);
  assert.equal(i, 4);
});

test("今日 9、累计 20 已手动领两类奖励，仅模拟补 1 抽和日常，不重复领周期或进度档", async () => {
  const { after } = sample20;
  const h = rewardCase({
    total: after.lottery.lotteryNum, tickets: after.tickets, today: after.war.complete[261211103],
    extra: after.lottery.cumulativeClaimedMap, claimed: after.war.taskClaimed, rewardClaimed: after.war.rewardClaimed,
  });
  await h.run();
  assert.deepEqual(draws(h), [1]);
  assert.deepEqual(writes(h).filter(([cmd]) => cmd === cmdTask).map(([, b]) => b.missionId), DAILY_DRAWS);
  assert.ok(!writes(h).some(([cmd]) => cmd === cmdTier));
  assert.equal(h.s.lotteryNum, 21);
});
