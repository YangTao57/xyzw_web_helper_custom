import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { g_utils } from "../src/utils/bonProtocol.js";
import { GameCommands } from "../src/utils/gameCommands.js";

// 真实 BON、注册表和生产队列，替换日志、缓存及网络出口。
const hook = registerHooks({ resolve(name, context, next) {
  const stub = name === "@/stores/cache" ? "export const $CacheManager={getCache:()=>({}),delCache(){}}"
    : name === "./logger.js" ? "const x=new Proxy({},{get:()=>()=>{}});export {x as wsLogger,x as gameLogger}" : "";
  return stub ? { url: "data:text/javascript," + encodeURIComponent(stub), shortCircuit: true } : next(name, context);
} });
let Client;
try { ({ XyzwWebSocketClient: Client } = await import("../src/utils/xyzwWebSocket.js")); }
finally { hook.deregister(); }

function offline(t) {
  const c = new Client({ url: "wss://offline.invalid" });
  c.connected = true;
  c.sent = [];
  c.socket = { readyState: WebSocket.OPEN, send: raw => c.sent.push(raw) };
  c.registry.encodePacket = raw => raw;
  t.after(() => c._clearTimers());
  return c;
}
const guard = { goldfish: () => true };
const cases = [
  ["system_buyitem", { itemId: 1012, buyNum: 50 }, "syncrewardresp"],
  ["artifact_lottery", { type: 2, lotteryNumber: 30, newFree: false }, "artifact_lotteryresp"],
  ["hero_recruit", { recruitNumber: 30, recruitType: 1, byClub: false }, "hero_recruitresp"],
  ["item_openbox", { itemId: 2004, number: 29 }, "item_openboxresp"],
  ["item_openpack", { itemId: 5304, number: 32, index: 0 }, "item_openboxresp"],
  ["item_batchclaimboxpointreward", {}, "item_openboxresp"],
  ["activity_claimtaskreward", { activityId: 2701011, missionId: 199 }, "activity_rewardresp"],
];

test("两套真实指令构造器 BON 往返，默认值、参数覆盖及原普通鱼竿不变", t => {
  const c = offline(t), commands = new GameCommands();
  for (const [cmd, args] of cases) {
    const packets = [c.registry.build(cmd, 5, 6, args)];
    if (typeof commands[cmd] === "function") packets.push(commands[cmd](5, 6, args));
    for (const packet of packets) {
      assert.equal(packet.cmd, cmd);
      assert.deepEqual(g_utils.bon.decode(packet.body), args);
      assert.equal(packet.seq, 6);
      assert.equal(packet.ack, 5);
    }
  }
  for (const [cmd, expected] of [
    ["system_buyitem", { itemId: 1012, buyNum: 1 }],
    ["activity_claimtaskreward", { activityId: 2701011, missionId: 101 }],
    ["artifact_lottery", { type: 1, lotteryNumber: 1, newFree: true }],
  ]) {
    for (const pkt of [commands[cmd](), c.registry.build(cmd, 0, 0, {})])
      assert.deepEqual(g_utils.bon.decode(pkt.body), expected);
  }
});

test("停止、排队超时和连接更换时撤销未发送的请求，普通指令不受影响", async t => {
  const c = offline(t);
  await assert.rejects(c.sendWithPromise("system_buyitem", {}, 15, guard), e => e.goldfishNotSent);
  assert.equal(c.sendQueue.length, 0);
  c._processQueueLoop();
  await assert.rejects(c.sendWithPromise("hero_recruit", {}, 1200, { goldfish: () => false }), e => e.goldfishNotSent);
  const wait = c.sendWithPromise("item_openbox", {}, 1200, guard);
  c.socket = { ...c.socket };
  await assert.rejects(wait, e => e.goldfishNotSent);
  assert.equal(c.sent.length, 0);
  const normal = c.sendWithPromise("hero_recruit", { recruitNumber: 10 }, 500);
  c._handlePromiseResponse({ cmd: "hero_recruitresp", code: 0, rawData: { ok: true } });
  assert.equal((await normal).ok, true);
});

test("拒绝未发送、错序、混淆、无序号回包，按本次序号结算，原样返回 400340", async t => {
  const c = offline(t);
  c._processQueueLoop();
  for (const [cmd, args, respCmd] of cases) {
    const reply = c.sendWithPromise(cmd, args, 1800, guard);
    const id = c.seq, good = { cmd: respCmd, code: 0, resp: id, rawData: { ok: id } };
    c._handlePromiseResponse(good);
    assert.ok(c.promises[id]);
    for (let i = 0; i < 120 && !c.promises[id]?.goldfishSent; i++)
      await new Promise(resolve => setTimeout(resolve, 8));
    assert.equal(c.promises[id]?.goldfishSent, true);
    assert.deepEqual(g_utils.bon.decode(c.sent.at(-1).body), args);
    for (const packet of [{ resp: id + 10 }, { resp: 0 }, { cmd: "syncresp" }])
      c._handlePromiseResponse({ ...good, ...packet });
    assert.ok(c.promises[id]);
    c._handlePromiseResponse(good);
    assert.equal((await reply).ok, id);
  }
  const failed = c.sendWithPromise("artifact_lottery", cases[1][1], 1800, guard);
  for (let i = 0; i < 120 && !c.promises[c.seq]?.goldfishSent; i++)
    await new Promise(resolve => setTimeout(resolve, 8));
  c._handlePromiseResponse({ cmd: "error", resp: c.seq, code: 400340 });
  await assert.rejects(failed, e => e.code === 400340 && e.requestCmd === "artifact_lottery");
  assert.equal(c.sent.length, cases.length + 1);
});
