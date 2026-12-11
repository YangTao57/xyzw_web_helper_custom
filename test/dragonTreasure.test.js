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
      261211103: opts.lotteryNum ?? 0,
      261211104: opts.lotteryNum ?? 0,
      261211105: opts.lotteryNum ?? 0,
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
      common[SIGN] = { record: s.signed ? { 1: fixture.signTimestamp } : {} };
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
      s.tickets += 10;
      return {
        code: 0,
        reward: fixture.observedFirstRun.signReward,
        activity: {
          commonActivityInfo: {
            [SIGN]: { record: { 1: fixture.signTimestamp } },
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
      assert.ok(body.id === 135 || body.id === 136);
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
      now: () => DAY_MS,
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

test("1. 首次执行完整流程：签到10+免费1→单抽+十连(11抽)→累计135/136→周期142→每日101/103/104/105→竞技场1次+102→免费通行证", async () => {
  const h = createScenario();
  const summary = await h.run();
  assert.equal(h.getStatus().status, "completed");
  assert.equal(h.s.signed, true);
  assert.equal(h.s.freeClaimed, true);
  assert.equal(h.s.lotteryNum, 11);
  assert.deepEqual(
    h.calls.filter(([c]) => c === "activity_lottery").map(([, b]) => b.times),
    [1, 10],
  );
  assert.equal(h.s.cumulativeClaimedMap[135], true);
  assert.equal(h.s.cumulativeClaimedMap[136], true);
  assert.equal(h.calls.filter(([c]) => c === "fight_startareaarena").length, 1);
  const claimedIds = h.calls
    .filter(([c]) => c === "activity_warordertaskclaim")
    .map(([, b]) => b.missionId);
  assert.deepEqual(claimedIds, [261211142, 261211101, 261211103, 261211104, 261211105, 261211102]);
  assert.deepEqual(h.s.rewardClaimed, { 1331: 1, 1332: 1, 1333: 1 });
  // 2 from cumulative 135/136 + 7 from pass reward = 9
  assert.equal(h.s.tickets, 9);
  assert.match(summary, /祈愿：0 → 11 抽/);
  assert.equal(h.storage.map.size, 1); // 仅保留 passRevision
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

test("5. 抽奖规划覆盖 1 张、<10 张、10 张、11 张、>11 张及阈值不明 fail-closed", async () => {
  assert.equal(planNextDraw(0, 1), 1);
  assert.equal(planNextDraw(0, 5), 1);
  assert.equal(planNextDraw(0, 10), 10);
  assert.equal(planNextDraw(0, 11), 1);
  assert.equal(planNextDraw(1, 10), 10);
  assert.equal(planNextDraw(11, 20), 0);
  assert.equal(planNextDraw(10, 5, { 135: true, 136: true }), 0);
  assert.throws(() => planNextDraw(-1, 5));
  assert.throws(() => planNextDraw(0, undefined));

  // 超过 11 张时只抽 1 + 10 = 11，保留余券并提示警告
  const hOver = createScenario({ signed: true, freeClaimed: true, tickets: 20, arena: 1 });
  await hOver.run();
  assert.deepEqual(
    hOver.calls.filter(([c]) => c === "activity_lottery").map(([, b]) => b.times),
    [1, 10],
  );
  assert.equal(hOver.s.lotteryNum, 11);
  assert.equal(hOver.getStatus().status, "warning");
  assert.ok(hOver.getStatus().warnings.some((w) => /未继续消费/.test(w)));

  // 恰好 10 张：十连 1 次达到周期任务 261211142，但累计奖励 135/136 低于 11 抽保守跳过并警告
  const hTen = createScenario({ signed: true, freeClaimed: true, tickets: 10, arena: 1 });
  await hTen.run();
  assert.deepEqual(
    hTen.calls.filter(([c]) => c === "activity_lottery").map(([, b]) => b.times),
    [10],
  );
  assert.equal(hTen.s.taskClaimed[261211142], true);
  assert.equal(hTen.calls.filter(([c]) => c === "activity_claimlotterycumulative").length, 0);
  assert.equal(hTen.getStatus().status, "warning");

  // 只有 1 张：单抽 1 次，不乱领未达标任务
  const hOne = createScenario({ signed: true, freeClaimed: true, tickets: 1, arena: 1 });
  await hOne.run();
  assert.deepEqual(
    hOne.calls.filter(([c]) => c === "activity_lottery").map(([, b]) => b.times),
    [1],
  );
  assert.equal(hOne.s.taskClaimed[261211142], false);
  assert.equal(hOne.s.taskClaimed[261211103], false);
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
    onSend: (cmd) => (cmd === "activity_getlotteryinfo" ? { lotteryInfo: {} } : undefined),
  });
  await hOmittedEmpty.run();
  assert.equal(hOmittedEmpty.getStatus().status, "warning");
  assert.ok(hOmittedEmpty.getStatus().warnings.some((w) => /阈值待核验/.test(w)));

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

test("8-12. 任务领取资格：已达标只领一次、已领不发、不足不发、周期142领取、未知143-159不因complete=11领取", async () => {
  const h = createScenario({
    signed: true,
    freeClaimed: true,
    lotteryNum: 11,
    arena: 1,
    includeUnknownPeriod: true,
    cumulativeClaimedMap: { 135: true, 136: true },
    taskClaimed: { 261211101: true },
    complete: { 261211105: 0 },
  });
  await h.run();
  const claimedIds = h.calls
    .filter(([c]) => c === "activity_warordertaskclaim")
    .map(([, b]) => b.missionId);
  assert.ok(claimedIds.includes(261211142));
  assert.ok(!claimedIds.includes(261211101)); // 已领不发
  assert.ok(!claimedIds.includes(261211105)); // 不足不发
  assert.ok(!claimedIds.includes(261211141)); // 盐场不发
  assert.ok(!claimedIds.includes(261211143)); // 未知周期不发
  assert.ok(!claimedIds.includes(261211159)); // 未知周期不发
  assert.equal(h.getStatus().status, "warning");
  assert.ok(h.getStatus().warnings.some((w) => /261211143/.test(w)));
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

  // 20. 回包含 reward 但独立回读 rewardClaimed 未变化 → warning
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
  await hMismatch.run();
  assert.equal(hMismatch.getStatus().status, "warning");
  assert.ok(hMismatch.getStatus().warnings.some((w) => /不一致/.test(w)));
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
  assert.equal(h1.s.lotteryNum, 11);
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
