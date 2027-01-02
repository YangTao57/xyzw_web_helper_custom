import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  NEW_YEAR_GOLDFISH_ACTIVITY_ID as ACT, MISSION_TIERS, DEFAULT_TARGETS, BOX_PRIORITY,
  bestReachableTier, calcDiamondBuyPlan, nextBox, simulateBoxReachablePoints, getClaimableMissionIds,
} from "../src/utils/batch/newYearGoldfishConfig.js";
import {
  createGoldfishPacer, runNewYearGoldfishAccount, createTasksNewYearGoldfish,
} from "../src/utils/batch/tasksNewYearGoldfish.js";

// 人工构造角色、时间、活动目录和回执。500 分整轮返箱数来自旧开箱日志，
// 模拟服务器只在整轮返箱，不假定实服轮内每一档的门槛。
const READ = "role_getroleinfo", BUY = "system_buyitem", DRAW = "artifact_lottery", HERO = "hero_recruit";
const OPEN = "item_openbox", OPEN_PACK = "item_openpack", RETURN = "item_batchclaimboxpointreward", CLAIM = "activity_claimtaskreward";
const ref = value => ({ value });
const memory = () => {
  const m = new Map();
  return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: k => m.delete(k) };
};
const all = { 1: 3680, 2: 92000, 3: 1300, 4: 0, 5: 300000 };
function fixture({ tasks = {}, stock = {}, money = 0, pool = 0, random = 0.5, record, lag = 0 } = {}) {
  const start = Date.parse("2027-01-02T09:00:00+08:00");
  let ms = start;
  const now = () => ms;
  const pause = async n => { ms += n; };
  const pace = createGoldfishPacer({ now, pause, random: () => random });
  const state = { task: { ...all, ...tasks }, record: record ?? {}, endTime: start + 7 * 86400000 };
  if (!record) for (const id of getClaimableMissionIds(state)) state.record[id] = 1;
  const activity = { activity: [{ id: ACT, openTime: start - 1, endTime: start + 7 * 86400000 }], commonActivityInfo: { [ACT]: state } };
  const role = { roleId: 123, items: {}, diamond: money, gold: 99999999, boxPoint: pool };
  function add(id, n) {
    const qty = (role.items[id]?.quantity ?? 0) + n;
    assert.ok(qty >= 0, "模拟服务拒绝透支 " + id);
    if (qty) role.items[id] = { quantity: qty }; else delete role.items[id];
  }
  for (const [id, n] of Object.entries(stock)) add(id, n);
  const calls = [], logs = [], storage = memory();
  const send = async (cmd, args) => {
    const entry = { cmd, args, start: now(), end: now() + lag };
    calls.push(entry);
    ms += lag;
    if (cmd === READ) return { code: 0, data: { role: structuredClone(role) } };
    if (cmd === "activity_get") return { code: 0, data: { activity: structuredClone(activity) } };
    if (cmd === BUY) {
      assert.equal(args.itemId, 1012);
      assert.ok(args.buyNum >= 1 && args.buyNum <= 50);
      role.diamond -= args.buyNum * 600;
      state.task[5] += args.buyNum * 600;
      add(1012, args.buyNum);
    } else if (cmd === DRAW) {
      assert.equal(args.type, 2); assert.equal(args.newFree, false);
      state.task[3] += args.lotteryNumber;
      add(1012, -args.lotteryNumber);
      add(1001, 1); add(2003, 1); add(5303, 1);
    } else if (cmd === HERO) {
      assert.equal(args.recruitType, 1); assert.equal(args.byClub, false);
      state.task[1] += args.recruitNumber; add(1001, -args.recruitNumber);
    } else if (cmd === OPEN) {
      const pts = { 2004: 50, 2003: 20, 2002: 10, 2001: 1 }[args.itemId] * args.number;
      const beforeQty = role.items[args.itemId]?.quantity ?? 0;
      const maxStep = args.itemId === 2001 ? 100 : 30;
      const allowedSteps = beforeQty < 10 ? [beforeQty] : beforeQty >= maxStep ? [maxStep, 10] : [10];
      assert.ok(allowedSteps.includes(args.number), "非法开箱数量(400122) " + args.itemId + ":" + args.number + " stock=" + beforeQty);
      add(args.itemId, -args.number);
      role.boxPoint += pts; state.task[2] += pts;
      if (args.itemId === 2004) add(5303, args.number);
    } else if (cmd === RETURN) {
      while (role.boxPoint >= 500) {
        role.boxPoint -= 500;
        add(2004, 4); add(2003, 2); add(2002, 2);
      }
    } else if (cmd === OPEN_PACK) {
      assert.equal(args.itemId, 5304);
      assert.equal(args.index, 0);
      assert.ok(args.number >= 1 && args.number <= 999);
      add(5304, -args.number);
      const got = Math.max(1, Math.floor(args.number / 4));
      add(5305, got);
      return { data: { role: { roleId: 0, items: structuredClone(role.items) }, reward: [{ type: 3, itemId: 5305, value: got }] } };
    } else if (cmd === CLAIM) {
      assert.equal(args.activityId, ACT);
      const id = args.missionId;
      assert.ok(getClaimableMissionIds(state).includes(id), "不得重领或试领 " + id);
      state.record[id] = 1800000000; add(5304, 2);
      return { data: { activity: { commonActivityInfo: { [ACT]: { record: { [id]: 1800000000 } } } },
        reward: [{ itemId: 5304, value: 2 }] } };
    } else assert.fail("未知命令 " + cmd);
    return { role: { roleId: 0, items: structuredClone(role.items), diamond: role.diamond, boxPoint: role.boxPoint } };
  };
  const opts = { now, pace, storage, send, expectedRole: 123, log: text => logs.push(text) };
  return { role, activity, state, send, calls, logs, opts, now, start, add,
    run: changes => runNewYearGoldfishAccount({ ...opts, ...changes }),
    writes: () => calls.filter(x => x.cmd !== READ && x.cmd !== "activity_get"),
    args: cmd => calls.filter(x => x.cmd === cmd).map(x => x.args) };
}

test("五类各 20 档、100 个连续编号，金杆第 9 档 450，盐罐 60，领取不受消耗目标截断", () => {
  assert.equal(ACT, 2701011);
  assert.deepEqual(DEFAULT_TARGETS, { recruit: 3680, boxPoints: 92000, goldenRod: 1300, saltJar: 60, diamondSpend: 300000 });
  const rows = Object.values(MISSION_TIERS);
  assert.ok(rows.every(a => a.length === 20 && a.every(({ target }, i) => !i || target > a[i - 1].target)));
  assert.deepEqual(rows.flat().map(t => t.missionId), Array.from({ length: 100 }, (_, i) => 101 + i));
  assert.deepEqual(rows.map(a => a.at(-1).target), [4000, 100000, 1750, 60, 500000]);
  assert.equal(rows[2][8].target, 450);
  assert.deepEqual(getClaimableMissionIds({ task: { 4: "6" }, record: { 161: 99, 162: 0 } }), [162]);
  assert.equal(getClaimableMissionIds({ task: { ...all, 4: 60 }, record: {} }).length, 90);
});

test("按 600 向上取整且用实际成本校验，已经达标不再买", () => {
  assert.deepEqual(calcDiamondBuyPlan(299399, 300000, 1200),
    { needDiamond: 601, costDiamond: 1200, buyCount: 2, reached: false, canBuy: true });
  assert.equal(calcDiamondBuyPlan(299399, 300000, 1199).canBuy, false);
  assert.equal(calcDiamondBuyPlan(300010, 300000, 0).reached, true);
  assert.throws(() => calcDiamondBuyPlan(-1, 300000, 1e6));
});

test("资源差一令、一竿、600 金砖或含整圈返还仍少 10 分，四项零消耗，仍可领取盐罐", async () => {
  const f = fixture({ tasks: { 1: 3679, 2: 91230, 3: 1299, 4: 3, 5: 299400 }, stock: { 2004: 10 } });
  delete f.state.record[161];
  const r = await f.run();
  assert.deepEqual(f.writes().map(x => [x.cmd, x.args.missionId ?? x.args.number]), [[CLAIM, 161], [OPEN_PACK, 2]]);
  assert.equal(r.details.filter(s => s.includes("跳过")).length, 4);
  assert.match(r.details.join(" "), /保底 760/);
  assert.deepEqual(f.args(BUY), []);
  assert.equal(f.role.gold, 99999999);
});

test("活动进度与 boxPoint 不混用，已有余额及多圈返还计入，不预估未核实的零散档位", () => {
  assert.deepEqual(BOX_PRIORITY.map(x => x.itemId), [2004, 2003, 2002, 2001]);
  const s = { 2004: 10 };
  assert.deepEqual(simulateBoxReachablePoints(s, 0, 770), { stockPoints: 500, cycles: 1, maxPoints: 760, canReach: false });
  assert.equal(simulateBoxReachablePoints({ 2002: 1 }, 490, 270).canReach, true);
  assert.equal(simulateBoxReachablePoints({}, 500, 261).canReach, false);
  assert.equal(simulateBoxReachablePoints({ 2001: 499 }, 0, 500).canReach, false);
  assert.equal(s[2004], 10);
  for (let x = 0; x < 51000; x += 41) {
    let potential = x, balance = 17 + x;
    while (balance >= 500) { balance -= 500; potential += 260; balance += 260; }
    assert.equal(simulateBoxReachablePoints({ 2001: x }, 17, 100000).maxPoints, potential);
  }
});

test("800 竿先花 30 万购 500 竿，再钓鱼补招募令与黄金箱，最后领奖，读取省略字段的增量包", async () => {
  const f = fixture({ tasks: { 1: 3678, 2: 91960, 3: 0, 5: 0 }, stock: { 1012: 800 }, money: 300000 });
  delete f.state.endTime;
  const r = await f.run();
  assert.equal(r.status, "completed", JSON.stringify(r));
  assert.equal(f.args(BUY).length, 10);
  assert.equal(f.role.diamond, 0);
  assert.equal(f.args(DRAW).length, 53);
  assert.deepEqual(f.args(HERO).map(x => x.recruitNumber), [1, 1]);
  assert.deepEqual(f.args(OPEN), [{ itemId: 2003, number: 10 }]);
  assert.deepEqual([...new Set(f.writes().map(x => x.cmd))], [BUY, DRAW, HERO, OPEN, RETURN, CLAIM, OPEN_PACK]);
  assert.equal(f.state.task[3], 1300);
  assert.match(r.details.join(" "), /5303 53，5304 0/);
  const count = f.writes().length;
  assert.equal((await f.run()).status, "skipped");
  assert.equal(f.writes().length, count);
});

for (const [gap, expected] of [[62, [30, 30, 1, 1]], [5, [1, 1, 1, 1, 1]], [30, [30]]]) {
  test("金杆和招募尾数精确补 " + gap, async () => {
    const f = fixture({ tasks: { 1: 3680 - gap, 3: 1300 - gap }, stock: { 1001: gap, 1012: gap } });
    assert.equal((await f.run()).status, "completed");
    assert.deepEqual(f.args(DRAW).map(x => x.lotteryNumber), expected);
    assert.deepEqual(f.args(HERO).map(x => x.recruitNumber), expected);
    assert.deepEqual(f.state.task, all);
  });
}

test("铂金优先，轮次返还铂金和黄金后重新排序，木箱不套用日常保留量，末批也结算", async () => {
  const f = fixture({ tasks: { 2: 91243 }, stock: { 2004: 10, 2002: 1, 2001: 7 } });
  const r = await f.run();
  assert.equal(r.status, "completed", JSON.stringify(r));
  assert.deepEqual(f.args(OPEN).map(x => [x.itemId, x.number]), [
    [2004, 10], [2004, 4], [2003, 2], [2001, 7], [2002, 3],
  ]);
  assert.ok(f.args(RETURN).length >= 2 && f.args(RETURN).length <= 5);
  assert.equal(f.state.task[2], 92020);
  assert.equal(f.role.items[2002], undefined);
  assert.match(r.details.join(" "), /5303 14/);
});

test("先领已有轮次奖再开，尾数换低分箱，无法精确补齐时只补最低面值一只", async () => {
  const f = fixture({ tasks: { 2: 91924 }, pool: 500 });
  await f.run();
  assert.equal(f.writes()[0].cmd, RETURN);
  assert.deepEqual([...new Set(f.args(OPEN).map(x => x.itemId))], [2003, 2002, 2004]);
  assert.equal(f.state.task[2], 92184);
  assert.equal(nextBox({ 2004: 55 }, 5000).number, 30);
  assert.equal(nextBox({ 2004: 40 }, 1450).number, 10);
  assert.deepEqual(nextBox({ 2004: 40, 2003: 20 }, 390), { itemId: 2003, number: 10, points: 20 });
  assert.deepEqual(nextBox({ 2004: 40 }, 390), { itemId: 2004, number: 10, points: 50 });
  assert.deepEqual(nextBox({ 2004: 4 }, 1000), { itemId: 2004, number: 4, points: 50 });
  assert.equal(nextBox({ 2001: 250 }, 300).number, 100);
  assert.equal(nextBox({ 2001: 55 }, 55).number, 10);
  assert.equal(nextBox({ 2001: 7 }, 7).number, 7);
  assert.equal(nextBox({ 2004: 80, 2001: 3 }, 3).itemId, 2001);
  assert.deepEqual(nextBox({ 2004: 1, 2003: 2 }, 1), { itemId: 2003, number: 2, points: 20 });
});

test("达标后最多可领 100 档，已领跳过，缺少领奖增量时回读，重复运行零写", async () => {
  const f = fixture({ tasks: { 1: 4000, 2: 100000, 4: 60, 3: 1750, 5: 500000 }, record: { 101: 100, 161: "0" } });
  const r = await f.run({ send: async (c, a) => {
    const result = await f.send(c, a);
    return c === CLAIM && a.missionId === 162 ? {} : result;
  } });
  assert.equal(f.args(CLAIM).length, 99);
  assert.ok(f.args(CLAIM).some(x => x.missionId === 161));
  assert.equal(f.args(CLAIM).at(-1).missionId, 200);
  assert.match(r.details.join(" "), /已开启 5304 道具 198 个/);
  assert.equal((await f.run()).status, "skipped");
  assert.equal(f.writes().length, 100);
});

for (const [random, costGap, openGap, claimGap] of [[0, 2000, 3000, 1000], [0.5, 2250, 4000, 1250], [0.999999, 2500, 5000, 1500]]) {
  test("虚拟时钟逐笔检查消耗 " + costGap + " ms，开箱 " + openGap + " ms，档位 " + claimGap + " ms", async () => {
    const f = fixture({ tasks: { 5: 269400, 3: 1298, 1: 3678, 2: 89700, 4: 60 },
      money: 30600, stock: { 2004: 46 }, random, record: {} });
    const result = await f.run();
    assert.equal(result.status, "completed", JSON.stringify(result));
    const operations = f.writes().filter(c => ![RETURN, CLAIM].includes(c.cmd));
    const opens = f.writes().filter(c => c.cmd === OPEN);
    const claims = f.writes().filter(c => c.cmd === CLAIM);
    assert.ok(operations.length >= 8 && opens.length >= 2 && claims.length === 90);
    for (const [list, gap] of [[operations, costGap], [opens, openGap], [claims, claimGap]])
      for (let i = 1; i < list.length; i++) assert.ok(list[i].start - list[i - 1].end >= gap);
  });
}

test("角色、活动、结束时间和目录异常均无写入", async () => {
  for (const change of [
    f => { f.activity.activity = []; delete f.activity.commonActivityInfo; },
    f => { f.state.endTime = f.start; },
    f => { f.state.isOpen = false; },
    f => { f.state.openTime = f.start + 60000; },
    f => { f.role.roleId = 891; },
    f => { delete f.state.task; },
    f => { f.state.task[1] = "??"; },
    f => { delete f.role.items; },
    f => { f.activity.activity = []; delete f.activity.commonActivityInfo[ACT]; },
  ]) {
    const f = fixture({ tasks: { 1: 3679 }, stock: { 1001: 1 } });
    change(f);
    const result = await f.run();
    assert.notEqual(result.status, "completed");
    assert.equal(f.writes().length, 0);
  }
});

test("发生超时或库存与进度矛盾不重发，未决跨运行保护，实际已有进度才能核销", async () => {
  for (const mode of ["timeout", "noCredit", "wrongRole", "readError"]) {
    const f = fixture({ tasks: { 5: 0 }, money: 300000 });
    let attempts = 0;
    const result = await f.run({ send: async (c, a) => {
      if (c === BUY) {
        attempts++;
        if (mode === "timeout") throw new Error("请求超时");
        if (mode === "wrongRole") return { role: { roleId: 556 } };
        return {};
      }
      if (attempts && mode === "readError") return { code: 200400 };
      return f.send(c, a);
    } });
    assert.equal(attempts, 1);
    assert.equal(result.verificationRequired, true);
    assert.match(result.warnings.join(" "), /待核验/);
    await f.run();
    assert.equal(f.args(BUY).length, 0);
    f.state.task[5] = 30000; f.role.diamond -= 30000; f.add(1012, 50);
    await f.run();
    assert.equal(f.args(BUY).length, 9);
    assert.equal(f.role.diamond, 0);
  }
});

test("购买进度增加却未加竿立即停止，400340 不尝试降批重发", async () => {
  for (const fail of [true, false]) {
    const f = fixture({ tasks: { 5: 0 }, money: 300000 });
    let writes = 0;
    const result = await f.run({ send: async (c, a) => {
      if (c === BUY) {
        writes++;
        if (fail) return { code: 400340 };
        const reply = await f.send(c, a);
        f.add(1012, -1);
        reply.role.items = structuredClone(f.role.items);
        return reply;
      }
      return f.send(c, a);
    } });
    assert.equal(writes, 1);
    assert.match(result.warnings.join(" "), fail ? /400340/ : /库存或进度不符/);
    assert.notEqual(result.status, "completed");
  }
});

test("上一步明确被拒仅终止该子项，继续独立招募，无自动重买", async () => {
  const f = fixture({ tasks: { 5: 0, 1: 3679 }, money: 300000, stock: { 1001: 1 } });
  let buys = 0;
  const r = await f.run({ send: (c, a) => c === BUY ? (++buys, { code: 3300050 }) : f.send(c, a) });
  assert.equal(buys, 1);
  assert.equal(f.args(HERO).length, 1);
  assert.equal(r.status, "partial");
});

test("响应后重算间隔，等待中用户停止、断线、活动结束都阻止下一单", async () => {
  for (const mode of ["stop", "lost", "end"]) {
    const f = fixture({ tasks: { 1: 3678 }, stock: { 1001: 2 }, lag: 120 });
    const limit = f.start + 2400;
    if (mode === "end") f.state.endTime = limit;
    const r = await f.run({
      stopped: () => mode === "stop" && f.now() >= limit,
      current: () => mode !== "lost" || f.now() < limit,
    });
    assert.equal(f.args(HERO).length, 1);
    assert.ok(["partial", "stopped"].includes(r.status));
  }
  const f = fixture({ tasks: { 1: 3678 }, stock: { 1001: 2 }, lag: 230 });
  await f.run();
  const actions = f.calls.filter(x => x.cmd === HERO);
  assert.equal(actions[1].start - actions[0].end, 2250);
});

test("领取异常、无 record 证据和重连错号不得盲领下一档", async () => {
  for (const fail of ["empty", "wrong", "error"]) {
    const f = fixture({ record: {} });
    let claims = 0;
    const result = await f.run({ send: (c, a) => {
      if (c !== CLAIM) return f.send(c, a);
      claims++;
      if (fail === "wrong") return { role: { roleId: 2 } };
      if (fail === "error") return { data: { code: 700010 } };
      return {};
    } });
    assert.equal(claims, 1);
    assert.equal(result.status, "warning");
  }
});

test("批量工厂逐号执行、防重入、去重角色、异常也清理连接及互斥状态", async () => {
  const ids = ["甲", "乙", "丙"];
  const events = [], logs = [];
  const f = fixture({ tasks: { 1: 3679 }, stock: { 1001: 1 } });
  const ws = { socket: {}, sendWithPromise(cmd, args, timeout, guard) {
    assert.ok(guard.goldfish()); return f.send(cmd, args);
  } };
  const deps = {
    ...f.opts, selectedTokens: ref([...ids, "甲"]), tokens: ref(ids.map(id => ({ id, token: id, name: id, roleId: 123 }))),
    isRunning: ref(false), shouldStop: ref(false), tokenStatus: ref({}), currentRunningTokenId: ref(null),
    addLog: v => logs.push(v.message), message: { info() {}, warning() {} },
    tokenStore: { getWebSocketClient: () => ws, getWebSocketStatus: () => "connected" },
    openReadOnly: async id => { events.push("+" + id); if (id === "乙") throw new Error("连接失败"); },
    closeReadOnly: async id => events.push("-" + id), acquireLease: async () => 9,
    releaseLease: async x => events.push(x), locks: { request: (_, __, fn) => fn({}) },
  };
  const { batchNewYearGoldfish: run } = createTasksNewYearGoldfish(deps);
  const batch = run();
  assert.deepEqual(await run(), []);
  assert.deepEqual((await batch).map(x => x.status), ["completed", "failed", "skipped"]);
  assert.deepEqual(events, ["+甲", "-甲", "+乙", "+丙", "-丙", 9]);
  assert.equal(f.args(HERO).length, 1);
  assert.equal(deps.isRunning.value, false);
  assert.equal(deps.currentRunningTokenId.value, null);
  assert.ok(logs.some(x => x.includes("同一角色")));
});

test("仅日常手动按钮，取消不执行，确认后只执行已勾选账号，选择变动需要重确认", () => {
  const text = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
  const vue = text("src/views/BatchDailyTasks.vue");
  assert.match(vue, /name="daily" tab="日常"[\s\S]*?@click="handleNewYearGoldfish"[\s\S]*?一键元旦拿金鱼/);
  assert.doesNotMatch(vue, /<n-button[^>]*secondary[^>]*@click="batchSaltTest"/);
  assert.doesNotMatch(vue, /type="warning"[^>]*@click="handleNewYearGoldfish"/);
  for (const file of ["src/utils/batch/constants.js", "src/utils/autoSchedule/weeklyPlan.js", "src/utils/batch/scheduledTaskAdapters.js"])
    assert.doesNotMatch(text(file), /batchNewYearGoldfish/);
  let options;
  const invoked = [], selectedTokens = ref(["A"]);
  const env = { ref, selectedTokens, useDialog: () => ({ warning: o => { options = o; } }),
    isRunning: ref(false), autoExecutionActive: ref(false), scheduledExecutionActive: ref(false),
    schedulesDisposed: false, configTransferBusy: ref(false), giftPreviewBusy: ref(false),
    createTaskDeps: () => ({}), openGenieReadOnly() {}, closeGenieReadOnly() {}, message: { warning() {} },
    createTasksNewYearGoldfish: () => ({ batchNewYearGoldfish: async ids => invoked.push(ids) }) };
  const section = vue.slice(vue.indexOf("const dialog = useDialog()"), vue.indexOf("const handleDragonTreasure ="));
  const click = new Function(...Object.keys(env), section + ";return handleNewYearGoldfish;")(...Object.values(env));
  click(); assert.deepEqual(invoked, []); assert.match(options.content, /300000/); options.onAfterLeave();
  click(); selectedTokens.value = ["B"]; options.onPositiveClick(); options.onAfterLeave();
  assert.deepEqual(invoked, []);
  click(); options.onPositiveClick(); assert.deepEqual(invoked, [["B"]]);
});

test("资源不足上限时自动降档至最近可达档位（金杆/金砖/宝箱）", async () => {
  assert.equal(bestReachableTier(3, 0, 1300, 985), 925);
  assert.equal(bestReachableTier(3, 100, 1300, 1085), 1050);
  assert.equal(bestReachableTier(2, 0, 92000, 97958), 92000);
  assert.equal(bestReachableTier(5, 9600, 300000, 263400), 240000);
  assert.equal(bestReachableTier(3, 0, 1300, 24), null);
  const f = fixture({ tasks: { 3: 100, 5: 0, 2: 0 }, stock: { 1012: 985, 2004: 740 }, money: 24000 });
  const ok = await f.run();
  assert.equal(ok.status, "completed", JSON.stringify(ok));
  assert.equal(f.state.task[5], 20400);
  assert.equal(f.state.task[3], 1050);
  assert.ok(f.state.task[2] >= 76000 && f.state.task[2] < 76500);
  assert.ok(f.args(RETURN).length > 0 && f.args(RETURN).length <= f.args(OPEN).length);
  assert.ok(f.args(OPEN).every(p => p.number <= (p.itemId === 2001 ? 100 : 30) && (p.number < 10 || p.number === 10 || p.number === (p.itemId === 2001 ? 100 : 30))));
});

test("角色进度低于已领档或金砖进度异常时决不从零重买", async () => {
  for (const bad of [undefined, null, -1]) {
    const f = fixture({ money: 300000 });
    f.state.task[5] = bad;
    assert.equal((await f.run()).status, "warning");
    assert.equal(f.writes().length, 0);
  }
});

test("只在库存和奖励能互相解释时承认鱼竿返还，预检仍不预支随机掉落", async () => {
  const f = fixture({ tasks: { 3: 1269 }, stock: { 1012: 31 } });
  const result = await f.run({ send: async (cmd, args) => {
    const r = await f.send(cmd, args);
    if (cmd === DRAW) { f.add(1012, 1); r.role.items = structuredClone(f.role.items); r.rewards = [{ itemId: 1012, value: 1 }]; }
    return r;
  } });
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(f.role.items[1012].quantity, 2);
  assert.equal(f.state.task[3], 1300);
  assert.match(result.details.join(" "), /档位回包 5303 0，5304 2/);
});

test("领奖后一次性开完 5304 道具，单次最高 999，超出自动分批", async () => {
  const f = fixture({ stock: { 5304: 1031 } });
  const r = await f.run();
  assert.equal(r.status, "completed", JSON.stringify(r));
  assert.deepEqual(f.args(OPEN_PACK), [
    { itemId: 5304, number: 999, index: 0 },
    { itemId: 5304, number: 32, index: 0 },
  ]);
  assert.equal(f.role.items[5304], undefined);
  assert.match(r.details.join(" "), /已开启 5304 道具 1031 个/);
});

test("道具扣至 0 时回包省略 quantity 字段（如 { itemId: 0 }）不误报库存缺失", async () => {
  const f = fixture({ tasks: { 2: 91500 }, stock: { 2004: 10 } });
  const r = await f.run({ send: async (cmd, args) => {
    const res = await f.send(cmd, args);
    if (cmd === OPEN && args.itemId === 2004 && !f.role.items[2004]) {
      res.role.items[2004] = { itemId: 0 };
    }
    return res;
  } });
  assert.equal(r.status, "completed", JSON.stringify(r));
  assert.equal(f.state.task[2], 92000);
});
