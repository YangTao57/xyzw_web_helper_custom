// 人工构造的响应、Vue 时钟和虚拟耗时。没有账号凭据或实服请求。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ref, computed } from "vue";
import { createTasksArena } from "../src/utils/batch/tasksArena.js";
import { pickArenaTargetId } from "../src/utils/batch/connectionManager.js";
import { isArenaOpenAt } from "../src/utils/batch/monthlyTopUp.js";
import { createTopUpPacer } from "../src/utils/batch/monthlyTopUpPacer.js";

const page = readFileSync(new URL("../src/views/BatchDailyTasks.vue", import.meta.url), "utf8");
const at = time => Date.parse("2026-12-31T" + time + "+08:00");
const FIGHT = "fight_startareaarena";
const DRAW = "artifact_lottery";
const TEAM = "presetteam_saveteam";
const TARGET = "arena_getareatarget";
const refOf = value => ({ value });

function prepare(options = {}) {
  let elapsed = 0;
  const initial = options.initial ?? at("12:00:00");
  const start = () => initial + elapsed;
  const events = [], logs = [], clients = new Map();
  const state = Array.from({ length: options.n ?? 1 }, (_, i) => ({
    id: "t" + i, roleId: 100 + i, fish: 318, arena: 238, rods: 20, tickets: 4, points: 0, team: 1,
    ...options.start,
  }));
  const tokens = state.map(({ id, roleId }) => ({ id, roleId, name: "测试" + id, token: "fake_" + id }));
  let high = 0;
  const trace = (id, cmd, params = {}) => {
    const event = { id, cmd, params, time: elapsed };
    events.push(event);
    if (events.length > 5000) throw Error("过多请求");
    return event;
  };
  const enter = id => {
    clients.set(id, { socket: {} });
    high = Math.max(high, clients.size);
  };
  if (options.connected) enter("t0");
  const d = {
    selectedTokens: refOf(tokens.map(t => t.id)), tokens: refOf(tokens), tokenStatus: refOf({}),
    isRunning: refOf(false), shouldStop: refOf(false), currentRunningTokenId: refOf(null),
    delayConfig: { command: 500, battle: 500, refresh: 1000, action: 300 },
    batchSettings: { maxActive: 16 }, pickArenaTargetId, currentSettings: { arenaFormation: 1 },
    loadSettings: () => options.switchTeam ? { arenaFormation: 2 } : null,
    topUpNow: start,
    topUpPace: createTopUpPacer({
      now: () => elapsed, random: () => options.random ?? 0,
      sleep: async ms => { elapsed += ms; options.onWait?.(d, events, clients); },
    }),
    topUpDisposed: () => !!options.disposed,
    message: { success() {}, warning() {} }, addLog: row => logs.push(row.message),
    async openTopUpConnection(id, stopped) {
      assert.ok(!stopped());
      trace(id, "open");
      enter(id);
    },
    async closeTopUpConnection(id) { trace(id, "close"); clients.delete(id); },
    releaseConnectionSlot(id) { trace(id, "release"); },
    tokenStore: {
      gameData: { roleInfo: { role: { roleId: -1, items: {} } }, battleVersion: 777 },
      getWebSocketStatus: id => clients.has(id) ? "connected" : "disconnected",
      getWebSocketClient: id => clients.get(id),
      async sendMessageWithPromise(id, cmd, params) {
        const e = trace(id, cmd, params);
        const s = state.find(r => r.id === id);
        elapsed += options.latency ?? 0;
        const supplied = options.response?.(e, s, d, events);
        if (supplied !== undefined) return supplied;
        switch (cmd) {
          case "activity_get":
            return { body: { activity: { myArenaInfo: { num: s.arena }, myMonthInfo: { 2: { num: s.fish } } } } };
          case "role_getroleinfo":
            return { role: { roleId: s.roleId, items: { 1007: { quantity: s.tickets }, 1011: { quantity: s.rods } },
              statisticsTime: { "artifact:normal:lottery:time": options.free ? 0 : start() / 1000 | 0 },
              statistics: { "artifact:point": s.points } } };
          case DRAW:
            s.fish += params.lotteryNumber;
            return {};
          case "artifact_exchange": s.points -= 20; return {};
          case "fight_startlevel": return { battleData: { version: 321 } };
          case "presetteam_getinfo": return { presetTeamInfo: { useTeamId: s.team } };
          case TEAM: s.team = params.teamId; return {};
          case "arena_startarea": return {};
          case TARGET: return { rankList: [{ roleId: 888 }] };
          case FIGHT: s.arena += options.points ?? 2; s.tickets--; return {};
          default: throw Error("意外命令 " + cmd);
        }
      },
    },
  };
  return { d, ...createTasksArena(d), state, events, logs, clients, high: () => high, elapsed: () => elapsed,
    list: cmd => events.filter(e => e.cmd === cmd) };
}

test("页面已打开且选中账号，跨过北京时间 06 点、22 点时原计算属性自动更新", () => {
  const autoNow = ref(at("05:59:59"));
  const source = page.match(/const isarenaActivityOpen = computed\([\s\S]*?\);/)[0];
  const open = new Function("computed", "autoNow", "isArenaOpenAt", source + "return isarenaActivityOpen;")(
    computed, autoNow, isArenaOpenAt);
  for (const [time, state] of [["05:59:59", false], ["06:00:00", true], ["17:20:00", true], ["21:59:59", true], ["22:00:00", false]]) {
    autoNow.value = at(time);
    assert.equal(open.value, state);
  }
  assert.match(page, /@click="batchTopUpArena"[^>]*!isarenaActivityOpen/);
  assert.doesNotMatch(page.match(/@click="batchTopUpFish"[^>]+/)[0], /isarenaActivityOpen/);
  for (const event of ["focus", "visibilitychange"]) {
    assert.ok(page.includes('addEventListener("' + event + '", syncArenaClock)'));
    assert.ok(page.includes('removeEventListener("' + event + '", syncArenaClock)'));
  }
});

test("定时入口在分派时重新读时间，独立于页面缓存", () => {
  const start = page.indexOf('["batchTopUpArena", "batcharenafight"].includes(taskName)');
  const source = page.slice(start, page.indexOf(") {", start));
  const disabled = new Function("taskName", "Date", "isArenaOpenAt", "return " + source);
  for (const time of ["05:59:59", "06:00:00", "22:00:00"]) {
    const date = { now: () => at(time) };
    assert.equal(disabled("batchTopUpArena", date, isArenaOpenAt), time !== "06:00:00");
    assert.equal(disabled("batchTopUpFish", date, isArenaOpenAt), false);
  }
});

for (const cmd of [DRAW, FIGHT]) {
  test(cmd + " 模拟 45 账号，选择去重、共用队列、换号不突发，响应耗时不抵扣间隔", async () => {
    const x = prepare({ n: 45, latency: 90, free: true, start: { arena: 232 } });
    x.d.selectedTokens.value.push("t0");
    const rows = await (cmd === DRAW ? x.batchTopUpFish() : x.batchTopUpArena());
    assert.equal(rows.length, 45);
    assert.ok(rows.every(r => r.status === "completed"));
    assert.equal(x.list(cmd).length, (cmd === DRAW ? 2 : 4) * 45);
    assert.equal(x.high(), 1);
    assert.equal(x.clients.size, 0);
    assert.equal(x.d.isRunning.value, false);
    assert.equal(x.d.currentRunningTokenId.value, null);
    const sent = x.events.filter(e => e.cmd !== "close");
    for (let i = 1; i < sent.length; i++) {
      const prev = sent[i - 1];
      const gap = prev.cmd === FIGHT ? 1500 : [DRAW, "arena_startarea"].includes(prev.cmd) ? 1200 : 500;
      assert.equal(sent[i].time - prev.time, gap + (prev.cmd === "open" ? 0 : 90));
    }
    assert.equal(x.elapsed(), sent.at(-1).time + 90);
  });
}

test("免费三次、十连、尾数和累计领取分开限速，次任务同样要等，保留较慢的设置", async () => {
  const x = prepare({ free: true, start: { fish: 305, points: 42 }, random: 0.999999 });
  x.d.delayConfig.action = 2200;
  await x.batchTopUpFish();
  assert.deepEqual(x.list(DRAW).map(e => e.params.lotteryNumber), [1, 1, 1, 10, 2]);
  assert.ok(x.list(DRAW).every(e => e.params.newFree && e.params.type === 1));
  assert.equal(x.list(DRAW)[1].time - x.list(DRAW)[0].time, 2200);
  const rewards = x.list("artifact_exchange");
  assert.equal(rewards.length, 2);
  assert.equal(rewards[1].time - rewards[0].time, 2200);
  await x.batchTopUpArena();
  assert.equal(x.list("open")[1].time - rewards[1].time, 2200);
  assert.equal(x.list(FIGHT)[0].time - x.list(TARGET)[0].time, 800);
  assert.deepEqual(x.list(FIGHT)[0].params, { targetId: 888, battleVersion: 321 });
});

test("月中按北京时间折算，已达标只查进度，鱼竿和门票不足不超用", async () => {
  const early = prepare({ initial: Date.parse("2026-12-01T00:01:00+08:00"), start: { fish: 10 } });
  await early.batchTopUpFish();
  assert.equal(early.state[0].fish, 11);
  const x = prepare({ start: { fish: 301, rods: 2, tickets: 0 }, switchTeam: true });
  assert.equal((await x.batchTopUpFish())[0].status, "partial");
  assert.equal(x.state[0].fish, 303);
  assert.equal((await x.batchTopUpArena())[0].status, "skipped");
  assert.equal(x.list(TEAM).length, 0);
  const y = prepare({ start: { arena: 240, fish: 320 } });
  await y.batchTopUpArena();
  await y.batchTopUpFish();
  assert.deepEqual(y.events.map(e => e.cmd), ["open", "activity_get", "close", "open", "activity_get", "close"]);
});

for (const [cmd, code, cooldown] of [[DRAW, "200400", 5000], [FIGHT, "400340", 8000], [TARGET, "操作过快", 5000]]) {
  test(cmd + " " + code + " 停止本号、不重试、跨账号冷却", async () => {
    const x = prepare({ n: 2, free: true, random: cooldown === 8000 ? 1 : 0,
      response(e) {
        if (e.id === "t0" && e.cmd === cmd) {
          if (cmd === FIGHT) return { code: 400340 };
          throw Error(code);
        }
      } });
    const [a, b] = await (cmd === DRAW ? x.batchTopUpFish() : x.batchTopUpArena());
    assert.equal(a.status, "warning");
    assert.match(a.details[0], new RegExp(code));
    if (code === "400340") assert.doesNotMatch(a.details[0], /操作过快/);
    assert.equal(b.status, "completed");
    assert.equal(x.list(cmd).filter(e => e.id === "t0").length, 1);
    assert.equal(x.list("open")[1].time - x.list(cmd)[0].time, cooldown);
  });
}

test("竞技场从无目标、目标请求异常或进度停滞退出，阵容恢复且不空转", async () => {
  for (const fault of ["empty", "error", "stuck"]) {
    const x = prepare({ switchTeam: true, points: 0, response(e) {
      if (e.cmd === TARGET && fault === "empty") return {};
      if (e.cmd === TARGET && fault === "error") throw Error("timeout");
    } });
    assert.equal((await x.batchTopUpArena())[0].status, "warning");
    assert.equal(x.list(TARGET).length, 1);
    assert.equal(x.list(FIGHT).length, fault === "stuck" ? 1 : 0);
    assert.deepEqual(x.list(TEAM).map(e => e.params.teamId), [2, 1]);
  }
});

test("竞技场 22 点前拿到对手，等到 22 点不再开战，只恢复原阵容，后续账号不建连", async () => {
  const x = prepare({ initial: at("21:59:55"), n: 2, switchTeam: true });
  const [first, next] = await x.batchTopUpArena();
  assert.equal(x.list(TARGET).length, 1);
  assert.equal(x.list(FIGHT).length, 0);
  assert.equal(x.list("open").length, 1);
  assert.equal(first.status, "partial");
  assert.equal(next.status, "skipped");
  assert.deepEqual(x.list(TEAM).map(e => e.params.teamId), [2, 1]);
});

test("竞技场 100 场为限，单场增加 1 时按每轮实测进度续打", async () => {
  const x = prepare({ points: 1, start: { arena: 0, tickets: 400 } });
  assert.equal((await x.batchTopUpArena())[0].status, "partial");
  assert.equal(x.list(FIGHT).length, 100);
  assert.equal(x.state[0].arena, 100);
});

test("手动停止、切换连接或换号会取消等待中的下一次钓鱼，预先在线的连接不被关闭", async () => {
  for (const why of ["stop", "socket", "token"]) {
    const x = prepare({ connected: true, free: true, onWait(d, events, clients) {
      if (events.at(-1)?.cmd !== DRAW) return;
      if (why === "stop") d.shouldStop.value = true;
      if (why === "token") d.tokens.value[0].token = "changed";
      if (why === "socket") clients.get("t0").socket = {};
    } });
    const [r] = await x.batchTopUpFish();
    assert.notEqual(r.status, "completed");
    assert.equal(x.list(DRAW).length, 1);
    assert.equal(x.list("close").length, 0);
    assert.equal(x.clients.size, 1);
  }
});

test("缺少进度、角色错误、超时和跨月均不盲目消耗", async () => {
  for (const cause of ["missing", "identity", "timeout", "midnight"]) {
    const x = prepare({ free: true, initial: cause === "midnight" ? at("23:59:59") : undefined,
      response(e) {
        if (cause === "missing" && e.cmd === "activity_get") return {};
        if (cause === "identity" && e.cmd === "role_getroleinfo") return { role: { roleId: 12345 } };
        if (cause === "timeout" && e.cmd === DRAW) throw Error("请求超时");
      } });
    const [r] = await x.batchTopUpFish();
    assert.notEqual(r.status, "completed");
    assert.equal(x.list(DRAW).length, cause === "timeout" ? 1 : 0);
    assert.equal(x.list("artifact_exchange").length, 0);
  }
});

test("关闭时整批不连接，钓鱼仍独立可用，时间跳过不是服务器警告", async () => {
  const x = prepare({ n: 3, initial: at("22:00:00"), start: { fish: 320 } });
  const skipped = await x.batchTopUpArena();
  assert.ok(skipped.every(r => r.status === "skipped" && !r.verificationRequired));
  assert.equal(x.events.length, 0);
  assert.ok((await x.batchTopUpFish()).every(r => r.status === "completed"));
  assert.equal(x.list("open").length, 3);
});

test("切阵后被限速，原阵容核对也必须等冷却。恢复失败时保留双方错误", async () => {
  const x = prepare({ switchTeam: true, response(e) {
    if (e.cmd === FIGHT) throw Object.assign(Error("操作太快，请稍后再试"), { code: 200400 });
    if (e.cmd === TEAM && e.params.teamId === 1) throw Error("timeout");
  } });
  const [r] = await x.batchTopUpArena();
  assert.equal(r.status, "warning");
  assert.equal(r.verificationRequired, true);
  assert.match(r.details[0], /200400/);
  assert.match(r.details[0], /恢复待核验/);
  assert.equal(x.list(FIGHT).length, 1);
  assert.equal(x.list("presetteam_getinfo").at(-1).time - x.list(FIGHT)[0].time, 5000);
  assert.equal(x.list(TEAM).length, 2);
  assert.equal(x.clients.size, 0);
});

test("临时连接被替换，仅释放名额。原连接未更换但其他人已改阵时不覆盖", async () => {
  for (const action of ["replaced", "changed"]) {
    const x = prepare({ switchTeam: true, response(e, s) {
      if (e.cmd !== FIGHT) return;
      if (action === "replaced") x.clients.set(e.id, { socket: {} });
      else s.team = 3;
    } });
    const [r] = await x.batchTopUpArena();
    assert.equal(r.status, "warning");
    assert.equal(x.list(TEAM).length, 1);
    assert.equal(x.list("close").length, action === "changed" ? 1 : 0);
    assert.equal(x.list("release").length, action === "replaced" ? 1 : 0);
  }
});
