import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as modules from "node:module";
import { runSkinAccount, skinEventDay, SKIN_ACT } from "../src/utils/batch/skinChallenge261225.js";
import { createTasksTower } from "../src/utils/batch/tasksTower.js";

// Projections of two Dec 25 recordings. Role IDs are replaced, state maps reduced to presence.
// Full role reads, inventory after draws, failures of transport, days 2–7 and time are synthetic.
const traces = JSON.parse(readFileSync(new URL("./fixtures/skin-261225.json", import.meta.url), "utf8").replace(/^\uFEFF/, ""));
// Preset and two type-6 receipts are reduced real records. The multi-hero recording used
// preset 2. Applying preset 1 and the following readbacks are simulated explicitly.
const slotLogs = JSON.parse(readFileSync(new URL("./fixtures/skin-slot1-261225.json", import.meta.url), "utf8").replace(/^\uFEFF/, ""));
const PRESET = "presetteam_getinfo", SAVE = "team_setteam";
const START = Date.parse("2026-12-25T00:00:00+08:00");
const date = day => START + (day - 1) * 86400000 + 3600000;
const READ = "role_getroleinfo", TEAM = "role_gettargetteam", INFO = "towers_getinfo";
const OPEN = "towers_start", FIGHT = "towers_fight", DRAW = "activity_startactbingo";
const noop = async () => {};
const copy = structuredClone;
const from = (name, num) => copy(traces[name].find(e => e.step === num).reply);
function storage() {
  const m = new Map();
  return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), state: () => JSON.parse([...m.values()][0]) };
}
function full(team, n, custom = {}) {
  const battleTeam = Object.fromEntries(Object.entries(team.team).map(([i, x]) => [i, x.id]));
  return { role: { roleId: 88, lordWeaponId: team.weaponId, battleTeam, custom,
    items: n ? { 5302: { itemId: 5302, quantity: n } } : {} } };
}
function replay(key, initial = 0) {
  const events = copy(traces[key]);
  const activityTeam = events.find(x => x.cmd === TEAM).reply.teamInfo;
  // Reopening the formation editor is deliberately omitted. We only read the first team.
  const expected = events.filter(x => x.cmd !== TEAM || x.reply.teamInfo === activityTeam);
  let n = initial;
  const seen = [], calls = [], journal = storage();
  const opts = { storage: journal, day: 1, now: () => date(1), pause: noop, expectedRole: 88,
    send: async (cmd, req) => {
      calls.push(cmd);
      if (cmd === READ) return full(activityTeam, n);
      // Only the battle and draw steps are replayed here. No preset was read on the low-VIP recording.
      if (cmd === PRESET) return { presetTeamInfo: { roleId: 88, presetTeamInfo: {} } };
      const event = expected.shift();
      assert.equal(cmd, event.cmd);
      assert.deepEqual(req, event.req);
      seen.push(event.step);
      if (cmd === FIGHT) n += event.reply.reward.find(x => x.itemId === 5302)?.value ?? 0;
      if (cmd === DRAW) n--;
      return event.reply;
    } };
  return { opts, seen, calls, journal, count: () => n };
}

test("真实通关字段，44 赛季，连续八层后只抽一次，重跑不花余票", async () => {
  const t = replay("clear", 2);
  const r = await runSkinAccount(t.opts);
  assert.equal(r.status, "completed", JSON.stringify(r));
  assert.deepEqual(t.seen, [5, 6, 11, 13, 15, 17, 20, 22, 24, 26, 28, 30]);
  assert.equal(t.count(), 2);
  assert.deepEqual(t.journal.state().drawn, [1]);
  const again = await runSkinAccount(t.opts);
  assert.equal(again.status, "skipped", JSON.stringify(again));
  assert.equal(t.count(), 2);
  assert.equal(t.calls.filter(x => x === DRAW).length, 1);
  assert.ok(!t.calls.some(c => [SAVE, "presetteam_setteam", "presetteam_saveteam"].includes(c) || c.includes("egame")));
});

test("真实低战力字段，29 赛季，单武将第2号位，五次战败只执行前三次", async () => {
  const t = replay("stuck", 3);
  const r = await runSkinAccount(t.opts);
  assert.equal(r.status, "warning", JSON.stringify(r));
  assert.equal(r.verificationRequired, false);
  assert.deepEqual(t.seen, [2, 3, 6, 8, 10, 12, 13, 14, 18, 19]);
  assert.equal(t.journal.state().streak[1].count, 3);
  assert.match(r.details[0], /开战3次，2胜3败/);
  assert.match(r.warnings[0], /第3层连败3次/);
  assert.equal(t.count(), 3);
  t.opts.send = async cmd => {
    t.calls.push(cmd);
    if (cmd === READ) return full(from("stuck", 3).teamInfo, 3);
    assert.equal(cmd, INFO);
    return from("stuck", 29);
  };
  assert.equal((await runSkinAccount(t.opts)).status, "skipped");
  assert.deepEqual(t.calls.slice(-2), [READ, INFO]);
  const manual = await runSkinAccount({ ...t.opts, storage: storage() });
  assert.match(manual.warnings.join(), /手动连败/);
  assert.deepEqual(t.calls.slice(-2), [READ, INFO]);
});

function simulation(day, n = 0, outcomes = []) {
  const info = from("stuck", 2).towerData, team = from("stuck", 3).teamInfo;
  const calls = [], journal = storage(), custom = {};
  const handle = async (cmd, req) => {
    if (cmd === READ) return full(team, n, custom);
    if (cmd === PRESET) return { presetTeamInfo: { roleId: 88, presetTeamInfo: {} } };
    if (cmd === TEAM) return { teamInfo: team };
    if (cmd === DRAW) {
      assert.deepEqual(req, { actId: 2612252, lightNumber: 1 });
      assert.ok(n > 0);
      n--;
      return from("clear", 30);
    }
    assert.equal(req.actId, SKIN_ACT);
    if (cmd === INFO) return copy({ towerData: info });
    const boss = req.towerType;
    const b = info.towerData[boss];
    assert.ok(!b.pass);
    if (cmd === OPEN) {
      assert.ok(!b.fighting);
      b.fighting = true;
      info.todayUseTickCnt++;
      return copy({ towerData: info });
    }
    assert.equal(cmd, FIGHT);
    assert.ok(b.fighting);
    const w = outcomes.shift() ?? true, floor = b.actTowerLv;
    const r = from("stuck", w ? 8 : 12);
    if (w) {
      info.levelRewardMap[boss * 1000 + floor] = true;
      b.maxWinCnt = floor;
      b.pass = floor === 8;
      if (!b.pass) b.actTowerLv++;
      if (floor === 6) n++;
    }
    b.towerScore++;
    b.fighting = w && !b.pass;
    return copy({ ...r, towerData: b, levelRewardMap: info.levelRewardMap, todayUseTickCnt: info.todayUseTickCnt });
  };
  const s = { info, team, custom, calls, journal, count: () => n, handle,
    called: cmd => calls.filter(x => x.cmd === cmd).map(x => x.req.towerType),
    opts: { storage: journal, expectedRole: 88, day, now: () => date(day), pause: noop,
      send: async (cmd, req) => { calls.push({ cmd, req }); return s.handle(cmd, req); } },
    run: () => runSkinAccount(s.opts),
    touched: (...types) => { for (const i of types) info.towerData[i].towerScore = 1; } };
  return s;
}

test("北京时间边界及1–6日只打当天，过第六层当日最多抽1次", async () => {
  assert.equal(skinEventDay(START - 1), 0);
  assert.equal(skinEventDay(START), 1);
  assert.equal(skinEventDay(START + 7 * 86400000 - 1), 7);
  assert.equal(skinEventDay(START + 7 * 86400000), 0);
  for (let day = 1; day <= 6; day++) {
    const s = simulation(day, 3);
    const result = await s.run();
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.deepEqual(s.called(OPEN), [day]);
    assert.deepEqual(s.called(FIGHT), Array(8).fill(day));
    assert.equal(s.called(DRAW).length, 1);
    assert.equal(s.count(), 3);
    await s.run();
    assert.equal(s.called(DRAW).length, 1);
  }
});

test("先两败再胜会清零，第七层连败三次仍抽一次", async () => {
  const s = simulation(4, 1, [false, false, ...Array(6).fill(true), false, false, false]);
  const result = await s.run();
  assert.match(result.warnings.join(), /第7层连败3次/);
  assert.equal(s.called(FIGHT).length, 11);
  assert.equal(s.called(OPEN).length, 5);
  assert.equal(s.called(DRAW).length, 1);
  assert.equal(s.count(), 1);
});

test("第七天排除首层战败、已开战、已领奖、已有自定义记录等，仅挑战新目标，三败换下一个", async () => {
  const s = simulation(7, 2, [false, false, false]);
  s.info.towerData[1].curMonsterStateData = { 61: {} };
  s.info.towerData[2].fighting = true;
  s.info.levelRewardMap[3001] = true;
  s.custom["act:multiTower:4:2612251"] = 1;
  const r = await s.run();
  assert.equal(r.status, "warning", JSON.stringify(r));
  assert.deepEqual(s.called(OPEN), [5, 5, 5, 6]);
  assert.equal(s.called(DRAW).length, 3);
  assert.equal(s.count(), 0);
  s.info.towerData[5] = from("stuck", 2).towerData.towerData[5];
  await s.run();
  assert.equal(s.called(OPEN).length, 4);
});

test("第七天无 Boss、没有主线时仍清空余票，零票不试抽", async () => {
  for (const n of [0, 4]) {
    const s = simulation(7, n);
    s.touched(1, 2, 3, 4, 5, 6);
    s.team.team = {};
    const r = await s.run();
    assert.equal(s.called(TEAM).length, 0);
    assert.equal(s.called(OPEN).length, 0);
    assert.equal(s.called(DRAW).length, n);
    assert.equal(r.status, n ? "completed" : "skipped");
  }
});

test("回读不一致时跳过挑战，仍执行末日抽奖，不切全局预设", async () => {
  const s = simulation(7, 2);
  const run = s.handle;
  s.handle = (cmd, req) => cmd === TEAM ? from("clear", 6)
    : cmd === SAVE ? copy(slotLogs.single.reply) : run(cmd, req);
  const r = await s.run();
  assert.match(r.warnings.join(), /回读的活动队伍/);
  assert.equal(s.called(OPEN).length, 0);
  assert.equal(s.called(DRAW).length, 2);
  assert.equal(s.called(SAVE).length, 1);
  assert.ok(s.calls.every(x => [READ, INFO, TEAM, DRAW, PRESET, SAVE].includes(x.cmd)));
});

test("活动、角色、本地记录、停止和跨日检查在写入前执行", async () => {
  for (const problem of ["role", "act", "storage", "stop", "day", "connection"]) {
    const s = simulation(3, 2);
    let flag = false;
    s.opts.pause = async () => { flag = true; };
    if (problem === "role") s.opts.expectedRole = 77;
    if (problem === "act") s.info.actId++;
    if (problem === "storage") s.journal.setItem = () => { throw new Error("quota"); };
    if (problem === "stop") s.opts.stopped = () => flag;
    if (problem === "day") s.opts.now = () => date(flag ? 4 : 3);
    if (problem === "connection") s.opts.checkConnection = () => !flag;
    const r = await s.run();
    assert.ok(["warning", "failed", "stopped"].includes(r.status), problem);
    assert.ok(s.calls.every(x => [READ, TEAM, INFO, PRESET].includes(x.cmd)));
  }
});

test("超时、错层、胜负与血量冲突均不算战败，刷新后不重发未知的战斗", async () => {
  for (const kind of ["timeout", "conflict", "boss", "packet"]) {
    const s = simulation(1);
    const run = s.handle;
    s.handle = (cmd, req) => {
      if (cmd !== FIGHT) return run(cmd, req);
      if (kind === "timeout") throw new Error("timeout");
      const reply = from("stuck", 12);
      reply.towerData.actTowerLv = 1;
      reply.towerData.maxWinCnt = 0;
      reply.levelRewardMap = {};
      if (kind === "boss") reply.towerData.towerType = 3;
      if (kind === "packet") delete reply.battleData;
      if (kind === "conflict") reply.battleData.result.isWin = true;
      return reply;
    };
    const r = await s.run();
    assert.ok(r.verificationRequired, kind);
    await s.run();
    assert.equal(s.called(OPEN).length, 1);
    assert.equal(s.called(FIGHT).length, 1);
    assert.deepEqual(s.journal.state().streak, {});
  }
});

test("单抽超时、错误回执或库存不降仅发一次，跨执行保留未决", async () => {
  for (const kind of ["timeout", "unchanged", "bad"]) {
    const s = simulation(7, 4);
    s.touched(1, 2, 3, 4, 5, 6);
    const run = s.handle;
    s.handle = (cmd, req) => {
      if (cmd !== DRAW) return run(cmd, req);
      if (kind === "timeout") throw new Error("timeout");
      return kind === "bad" ? {} : from("clear", 30);
    };
    assert.ok((await s.run()).verificationRequired);
    assert.ok((await s.run()).verificationRequired);
    assert.equal(s.called(DRAW).length, 1);
    assert.equal(s.journal.state().draw.before, 4);
  }
});

test("发生扣减后丢包，下次按新库存续抽，同一张票不重复发送", async () => {
  const s = simulation(7, 3);
  s.touched(1, 2, 3, 4, 5, 6);
  const run = s.handle;
  s.handle = async (cmd, req) => {
    const r = await run(cmd, req);
    if (cmd === DRAW) throw new Error("timeout");
    return r;
  };
  assert.ok((await s.run()).verificationRequired);
  s.handle = run;
  assert.equal((await s.run()).status, "completed");
  assert.equal(s.called(DRAW).length, 3);
  assert.equal(s.count(), 0);
});

test("原批量工厂、定时结果、同角色去重、释放连接", async () => {
  const s = simulation(1), ref = value => ({ value }), results = [], closed = [], client = {};
  const deps = {
    selectedTokens: ref(["a", "a", "b"]), tokens: ref(["a", "b"].map(id => ({ id, roleId: 88 }))),
    tokenStatus: { value: {}, recordResult: (...args) => results.push(args) },
    currentRunningTokenId: ref(null), shouldStop: ref(false), isRunning: ref(false),
    openStarConnection: noop, closeStarConnection: async id => closed.push(id),
    tokenStore: { getWebSocketClient: () => client, sendMessageWithPromise: (id, cmd, req) => s.opts.send(cmd, req) },
    skinNow: s.opts.now, skinPause: noop, addLog() {},
    skinEnv: { localStorage: s.journal, navigator: { locks: { request: (_key, _opts, fn) => fn() } } },
  };
  await createTasksTower(deps).skinChallenge();
  assert.deepEqual(results.map(x => x[1]), ["completed", "skipped"]);
  assert.deepEqual(closed, ["a", "b"]);
  assert.equal(s.called(DRAW).length, 1);
  assert.equal(deps.isRunning.value, false);
  assert.equal(deps.currentRunningTokenId.value, null);
});

test("不同日期保留旧入口和旧领奖协议", async () => {
  const source = readFileSync(new URL("../src/utils/batch/tasksTower.js", import.meta.url), "utf8");
  assert.match(source, /"activity_startactegame"/);
  const calls = [], ref = value => ({ value });
  const deps = { selectedTokens: ref(["a"]), tokens: ref([{ id: "a", name: "A" }]),
    tokenStatus: ref({}), currentRunningTokenId: ref(null), isRunning: ref(false), shouldStop: ref(false),
    skinNow: () => Date.parse("2027-01-04T12:00:00+08:00"),
    addLog() {}, message: { success() {}, info() {} }, ensureConnection: async () => calls.push("legacy"),
    tokenStore: { sendMessageWithPromise: async (id, cmd) => { calls.push(cmd); return {}; },
      closeWebSocketConnection() {} }, releaseConnectionSlot() {} };
  await createTasksTower(deps).skinChallenge();
  assert.deepEqual(calls, ["legacy", INFO]);
});

test("真实 WebSocket 客户端注册、旧包隔离、唯一无序号回执及超时撤队", {
  skip: typeof modules.registerHooks !== "function" && "本机 Node 暂不支持 registerHooks",
}, async () => {
  const stubs = {
    "@/stores/cache": "export const $CacheManager={getCache(){return {}},delCache(){}}",
    "./logger.js": "export const wsLogger=new Proxy({},{get:()=>()=>{}}),gameLogger=wsLogger",
    "./bonProtocol.js": "export const bonProtocol={},g_utils={}",
  };
  const hook = modules.registerHooks({ resolve(id, ctx, next) {
    return stubs[id] ? { url: "data:text/javascript," + encodeURIComponent(stubs[id]), shortCircuit: true } : next(id, ctx);
  } });
  let Client;
  try { ({ XyzwWebSocketClient: Client } = await import("../src/utils/xyzwWebSocket.js")); }
  finally { hook.deregister(); }
  const c = new Client({ url: "ws://offline.invalid", utils: {} });
  const native = globalThis.WebSocket;
  try {
    globalThis.WebSocket = { OPEN: 1 };
    c.connected = true;
    c.socket = { readyState: 1 };
    const params = { actId: 2612252, lightNumber: 1 };
    assert.deepEqual(c.registry.commands.get(DRAW)(1, 2, params).body, params);
    assert.ok(c.registry.commands.has("activity_startactegame"));
    const task = c.sendWithPromise(DRAW, params, 100);
    const req = c.sendQueue.shift();
    c._handlePromiseResponse({ cmd: DRAW + "resp", resp: req.seq + 5, rawData: {} });
    c._handlePromiseResponse({ cmd: "syncresp", resp: req.seq, rawData: {} });
    assert.ok(c.promises[req.seq]);
    c._handlePromiseResponse({ cmd: DRAW + "resp", rawData: { gridIdList: [6] } });
    assert.deepEqual((await task).gridIdList, [6]);
    assert.deepEqual(c.registry.commands.get(SAVE)(0, 5, slotLogs.single.req).body, slotLogs.single.req);
    for (const numbered of [true, false]) {
      const req = c.sendWithPromise(SAVE, slotLogs.single.req, 200);
      const seq = c.sendQueue.shift().seq;
      const ack = { cmd: "syncteamresp", code: 0, rawData: copy(slotLogs.single.reply.data) };
      c._handlePromiseResponse({ ...ack, resp: seq + 20 });
      c._handlePromiseResponse({ ...ack, cmd: "presetteam_saveteamresp", resp: seq });
      c._handlePromiseResponse({ ...ack, rawData: { roleTeam: { battleTeamInfo: { 1: {} } } } });
      assert.ok(c.promises[seq]);
      c._handlePromiseResponse({ ...ack, ...(numbered ? { resp: seq } : {}) });
      assert.equal((await req).roleTeam.battleTeamInfo[6][2].heroId, 106);
    }
    await assert.rejects(c.sendWithPromise(SAVE, slotLogs.single.req, 5), /超时/);
    assert.equal(c.sendQueue.length, 0);
    for (const cmd of [DRAW, OPEN, FIGHT]) {
      await assert.rejects(c.sendWithPromise(cmd, cmd === DRAW ? params : { actId: SKIN_ACT }, 5), /超时/);
      assert.equal(c.sendQueue.length, 0);
    }
  } finally { globalThis.WebSocket = native; }
});

function targetReply(req) {
  const team = Object.fromEntries(Object.entries(req.battleTeam).map(([i, id]) => [i, { id, index: +i }]));
  return { teamInfo: { team, roleId: 88, weaponId: req.lordWeaponId, petUId: req.petUId } };
}
function receiptFor(req) {
  const slots = Object.fromEntries(Object.entries(req.battleTeam).map(([i, heroId]) => [i, { heroId }]));
  return { cmd: "syncteamresp", code: 0, data: { roleTeam: { roleId: 88, battleTeamInfo: { 6: slots },
    weapon: { 6: { weaponId: req.lordWeaponId } }, pet: { 6: { petUId: req.petUId } } } } };
}
const wantedOne = { teamType: 6, cCMonsterId: 0, battleTeam: { 0:118, 1:113, 2:110, 3:104, 4:102 },
  lordWeaponId: 9, petUId: "sample-pet" };

function setupSlot(preset = copy(slotLogs.preset), current = copy(slotLogs.multi.req), day = 1) {
  const s = simulation(day);
  const run = s.handle;
  s.current = current;
  s.handle = async (cmd, req) => {
    if (cmd === PRESET) { assert.deepEqual(req, {}); return preset; }
    if (cmd === TEAM) {
      assert.deepEqual(req, { targetId: 88, teamType: 6, cCMonsterId: 0 });
      return targetReply(s.current);
    }
    if (cmd === SAVE) {
      assert.equal(req.teamType, 6);
      s.current = copy(req);
      return receiptFor(req);
    }
    const reply = await run(cmd, req);
    if (cmd === FIGHT) reply.battleData.leftTeam.team = targetReply(s.current).teamInfo.team;
    return reply;
  };
  return s;
}

test("真实预设表里当前槽为2，固定选1，替换旧活动队伍并回读，主线与全局预设均不改", async () => {
  const s = setupSlot();
  const r = await s.run();
  assert.equal(r.status, "completed", JSON.stringify(r));
  assert.match(r.details.join(), /阵容槽1，已同步/);
  assert.deepEqual(s.calls.slice(0, 7).map(x => x.cmd), [READ, INFO, PRESET, TEAM, SAVE, TEAM, OPEN]);
  assert.deepEqual(s.calls.find(x => x.cmd === SAVE).req, wantedOne);
  assert.ok(s.calls.every(x => [READ, INFO, PRESET, TEAM, SAVE, OPEN, FIGHT, DRAW].includes(x.cmd)));
  assert.equal(s.called(SAVE).length, 1);
  assert.equal(s.called(FIGHT).length, 8);
  assert.equal(s.called(DRAW).length, 1);
  assert.ok(!s.journal.state().teamPending);
  assert.equal((await s.run()).status, "skipped");
  assert.equal(s.called(PRESET).length, 1);
  assert.equal(s.called(SAVE).length, 1);
});

test("活动已与槽1一致时跳过保存。仅武器、宠物或站位不同时仍同步", async () => {
  for (const attr of ["same", "weapon", "pet", "positions", "empty"]) {
    const current = copy(wantedOne);
    if (attr === "weapon") current.lordWeaponId = 8;
    if (attr === "pet") current.petUId = "";
    if (attr === "positions") Object.assign(current.battleTeam, { 0: 113, 1: 118 });
    if (attr === "empty") current.battleTeam = {};
    const s = setupSlot(undefined, current);
    const r = await s.run();
    assert.equal(r.status, "completed", JSON.stringify(r));
    assert.equal(s.called(SAVE).length, attr === "same" ? 0 : 1);
    assert.deepEqual(s.current, wantedOne);
  }
});

test("真实单将保存回执按活动位置2校验，阵容槽1为空或明确未解锁时使用主线", async () => {
  for (const mode of ["empty", "locked", "missing"]) {
    const s = setupSlot({ presetTeamInfo: { roleId: 88, presetTeamInfo: mode === "empty" ? { 1: { teamInfo: {} } } : {} } });
    const run = s.handle;
    s.handle = async (cmd, req) => {
      if (cmd === PRESET && mode === "locked") throw Object.assign(new Error("预设阵容未解锁"), { code: 100 });
      if (cmd === SAVE) {
        assert.deepEqual(req, slotLogs.single.req);
        s.current = copy(req);
        return copy(slotLogs.single.reply);
      }
      return run(cmd, req);
    };
    const r = await s.run();
    assert.equal(r.status, "completed", JSON.stringify(r));
    assert.match(r.details.join(), /使用当前主线/);
    assert.equal(s.called(SAVE).length, 1);
    assert.equal(s.called(OPEN).length, 1);
  }
});

test("真实多将保存格式，槽1内容构造成与日志中手动选择的队伍相同", async () => {
  const preset = copy(slotLogs.preset);
  const slots = preset.presetTeamInfo.presetTeamInfo;
  slots[1] = slots[2];
  const s = setupSlot(preset, slotLogs.single.req);
  const run = s.handle;
  s.handle = async (cmd, req) => {
    if (cmd === SAVE) {
      assert.deepEqual(req, slotLogs.multi.req);
      s.current = req;
      return copy(slotLogs.multi.reply);
    }
    return run(cmd, req);
  };
  const r = await s.run();
  assert.equal(r.status, "completed", JSON.stringify(r));
  assert.equal(s.called(OPEN).length, 1);
});

test("角色错配、队伍缺失、重复武将、查询超时或已在战斗均不能写入不同的队伍", async () => {
  for (const reason of ["presetRole", "bad", "malformed", "teamRole", "network", "fighting"]) {
    const p = copy(slotLogs.preset);
    if (reason === "presetRole") p.presetTeamInfo.roleId++;
    if (reason === "bad") p.presetTeamInfo.presetTeamInfo[1].teamInfo[1].heroId = 118;
    if (reason === "malformed") delete p.presetTeamInfo;
    const s = setupSlot(p);
    if (reason === "fighting") s.info.towerData[1].fighting = true;
    const run = s.handle;
    s.handle = async (cmd, req) => {
      if (cmd === PRESET && reason === "network") throw new Error("timeout");
      const reply = await run(cmd, req);
      if (cmd === TEAM && reason === "teamRole") reply.teamInfo.roleId++;
      return reply;
    };
    const r = await s.run();
    assert.ok(r.verificationRequired, reason);
    assert.ok(!s.calls.some(x => [OPEN, FIGHT, SAVE].includes(x.cmd)), reason);
  }
});

test("保存超时后仅读回确认，不重复写入。不匹配时不扣挑战次数，之后可按实况恢复", async () => {
  for (const applied of [true, false]) {
    const s = setupSlot();
    const run = s.handle;
    s.handle = async (cmd, req) => {
      if (cmd === SAVE) {
        if (applied) s.current = req;
        throw new Error("请求超时");
      }
      return run(cmd, req);
    };
    const r = await s.run();
    if (!applied) {
      assert.equal(r.verificationRequired, true);
      await s.run();
      assert.equal(s.called(OPEN).length, 0);
      assert.deepEqual(s.journal.state().tried, []);
      s.current = copy(wantedOne);
      await s.run();
    }
    assert.equal(s.called(SAVE).length, 1);
    assert.equal(s.called(OPEN).length, 1);
    assert.ok(!s.journal.state().teamPending);
  }
});

test("拒绝错账号、错类型、错误英雄以及错误命令的保存结果", async () => {
  for (const reason of ["role", "type", "hero", "cmd", "server"]) {
    const s = setupSlot();
    const run = s.handle;
    s.handle = async (cmd, req) => {
      if (cmd !== SAVE) return run(cmd, req);
      if (reason === "server") throw Object.assign(new Error("服务器拒绝"), { code: 400340 });
      const receipt = receiptFor(req);
      const rt = receipt.data.roleTeam;
      if (reason === "role") rt.roleId++;
      if (reason === "type") rt.battleTeamInfo = { 1: rt.battleTeamInfo[6] };
      if (reason === "hero") rt.battleTeamInfo[6][0].heroId = 105;
      if (reason === "cmd") receipt.cmd = "presetteam_saveteamresp";
      return receipt;
    };
    const r = await s.run();
    assert.ok(r.verificationRequired);
    assert.equal(s.called(SAVE).length, 1);
    assert.equal(s.called(OPEN).length, 0);
    assert.equal(s.called(FIGHT).length, 0);
  }
});

test("第七天从零补打多个新 Boss 时只同步一次，六票均抽完", async () => {
  const s = setupSlot(undefined, undefined, 7);
  const r = await s.run();
  assert.equal(r.status, "completed", JSON.stringify(r));
  assert.equal(s.called(SAVE).length, 1);
  assert.deepEqual(s.called(OPEN), [1,2,3,4,5,6]);
  assert.equal(s.called(DRAW).length, 6);
  assert.equal(s.count(), 0);
});
