import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createPackJournal, runBackpackAccount } from "../src/utils/batch/backpackOpen.js";

const READ = "role_getroleinfo";
const REPLY = "role_getroleinforesp";
const OPEN = "item_openpack";
const noop = async () => {};
const stubs = {
  "@/stores/cache": "export const $CacheManager={getCache(){return {}},delCache(){}}",
  "./logger.js": "export const wsLogger=new Proxy({},{get:()=>()=>{}}),gameLogger=wsLogger",
  "./bonProtocol.js": "export const bonProtocol={},g_utils={}",
};
const hook = registerHooks({ resolve(id, ctx, next) {
  return stubs[id] ? { url: "data:text/javascript," + encodeURIComponent(stubs[id]), shortCircuit: true } : next(id, ctx);
} });
let Client;
try { ({ XyzwWebSocketClient: Client } = await import("../src/utils/xyzwWebSocket.js")); }
finally { hook.deregister(); }

function role(qty, id = 88) {
  return { role: { roleId: id, items: qty ? { 3001: { itemId: 0, quantity: qty } } : {} } };
}
function task(send, log = () => {}) {
  const data = new Map();
  const journal = createPackJournal({
    getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k),
  });
  return runBackpackAccount({ send, log, expectedRole: 88, journal, rows: [{ itemId: 3001, name: "金币礼包", all: true, quantity: 1 }],
    write: (_, action) => action(), pause: noop });
}

// Exercise the real init, queue, sendWithPromise and incoming JSON packet path.
// Only the wire, cache and log destinations are simulated.
function connection(t, onWire) {
  const client = new Client({ url: "ws://offline.invalid", utils: {} });
  const Native = globalThis.WebSocket;
  class OfflineSocket {
    static OPEN = 1;
    readyState = 1;
    send(data) {
      const request = JSON.parse(data);
      queueMicrotask(() => onWire(request, packet => this.onmessage({ data: JSON.stringify(packet) })));
    }
  }
  try {
    globalThis.WebSocket = OfflineSocket;
    client.init();
  } finally { globalThis.WebSocket = Native; }
  client._setupHeartbeat = () => {};
  // Same bootstrap callback as tokenStore.createWebSocketConnection.
  client.onConnect = () => client.send(READ);
  client.socket.onopen();
  t.after(() => { client.connected = false; client._clearTimers(); });
  return client;
}

test("建连查询先回，背包读取本次查询的库存，开包后也忽略迟到的旧库存", async t => {
  let bootstrap, lastRead, qty = 22;
  const writes = [], matched = [];
  const client = connection(t, (req, deliver) => {
    if (req.cmd === OPEN) {
      writes.push(req.body.number); qty -= req.body.number;
      deliver({ cmd: "item_openboxresp", code: 0, resp: req.seq, body: { role: { items: {} }, reward: [] } }); return;
    }
    assert.equal(req.cmd, READ);
    if (!bootstrap) { bootstrap = req.seq; return; }
    if (!lastRead) deliver({ cmd: REPLY, code: 0, seq: 71, resp: bootstrap, body: role(700) });
    if (writes.length) deliver({ cmd: REPLY, code: 0, seq: 81, resp: lastRead, body: role(22) });
    lastRead = req.seq;
    deliver({ cmd: REPLY, code: 0, seq: 90 + req.seq, resp: req.seq, body: role(qty) });
  });
  const result = await task(async (cmd, args) => {
    const reply = await client.sendWithPromise(cmd, args, 2000);
    if (cmd === READ) matched.push(reply.__dreamDiagnostic);
    return reply;
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(writes, [22]);
  assert.ok(matched.length >= 3 && matched.every(m => m.requestSeq === m.resp && m.matchMode === "resp"));
  assert.match(result.details.join(" "), /目标 22，已确认 22，待开 0/);
});

function routed(ids, requests = ids, queued = []) {
  const client = Object.create(Client.prototype);
  const seen = [];
  Object.assign(client, { promises: {}, roleInfoReads: new Set(ids), unnumberedRoleReplies: 0, sendQueue: queued });
  for (const id of requests) client.promises[id] = { originalCmd: READ,
    resolve: value => seen.push([id, value.__dreamDiagnostic?.matchMode]), reject: error => seen.push([id, error.code]) };
  const recv = (resp, cmd = REPLY, code = 0) => client._handlePromiseResponse({ resp, cmd, code, rawData: role(22) });
  return { client, seen, recv };
}

test("新查询先回、上次查询已超时、错误码晚到均只按原序号匹配", () => {
  const a = routed([1, 2], [2]);
  a.recv(2, READ); a.recv(1, REPLY, 200400);
  assert.deepEqual(a.seen, [[2, "resp"]]);
  const b = routed([6, 7], [7]); b.recv(6, REPLY, 200400);
  assert.deepEqual(b.seen, []); b.recv(7, REPLY, 200400); assert.deepEqual(b.seen, [[7,200400]]);
  const generic = routed([3]); generic.recv(3, "_sys/error", 200400);
  assert.deepEqual(generic.seen, [[3,200400]]); assert.equal(generic.client.roleInfoReads.size, 0);
});

test("无序号的建连回包不能匹配尚在队列中的业务查询", () => {
  const r = routed([1], [2], [{ cmd: READ, seq: 2 }]);
  r.recv(undefined); r.recv(2); assert.deepEqual(r.seen, []);
  r.client.sendQueue = []; r.client.roleInfoReads.add(2); r.recv(0, "Role_GetRoleInfo");
  assert.deepEqual(r.seen, [[2, "cmd-fallback"]]);
});

test("两笔已发送的查询重叠时不猜无序号回包，后续独立查询可继续兼容旧协议", () => {
  const r = routed([4, 5], [5]); r.recv(0); r.recv(undefined, READ);
  assert.deepEqual(r.seen, []); assert.equal(r.client.roleInfoReads.size, 0);
  r.client.roleInfoReads.add(8);
  r.client.promises[8] = { originalCmd: READ, resolve: d => r.seen.push([8,d.__dreamDiagnostic.matchMode]) };
  r.recv(undefined); assert.deepEqual(r.seen, [[8,"cmd-fallback"]]);
  const mixed = routed([6, 7], [7]); mixed.recv(0); mixed.recv(7); assert.deepEqual(mixed.seen, [[7,"resp"]]);
  assert.equal(mixed.client.roleInfoReads.size, 0);
});

test("角色回包永远不会结算另一种命令，未跟踪的无序号广播不能充当角色回包", () => {
  const r = routed([], [3]); r.client.promises[3].originalCmd = OPEN;
  r.recv(3); assert.deepEqual(r.seen, []); assert.ok(r.client.promises[3]);
  const empty = routed([], [8]); empty.recv(0); empty.recv(-1); assert.deepEqual(empty.seen, []);
});

test("已确认的两种角色回包名都支持。合规的无序号回包仍需从本角色背包读到扣减", async () => {
  for (const cmd of ["Role_GetRoleInfo", "ROLE_GETROLEINFORESP"]) {
    let qty = 4;
    const result = await task(async (command, args) => {
      if (command === OPEN) { qty -= args.number; return {}; }
      return { cmd, data: role(qty) };
    });
    assert.equal(result.status, "completed"); assert.equal(qty, 0);
  }
});

test("读取前和扣减后各透入一次错配只补读库存，开包始终只有一笔", async () => {
  let reads = 0, qty = 7;
  const writes = [], logs = [];
  const result = await task(async (cmd, args) => {
    if (cmd === OPEN) { writes.push(args.number); qty -= args.number; return {}; }
    ++reads;
    if (reads === 1 || reads === 4) return { ...role(900), __dreamDiagnostic: { requestCmd: READ, responseCmd: REPLY, requestSeq: 10, resp: 4, matchMode: "cmd-fallback" } };
    return role(qty);
  }, line => logs.push(line));
  assert.equal(result.status, "completed"); assert.deepEqual(writes, [7]); assert.equal(reads, 5);
  assert.equal(logs.filter(line => /请求序号 10，回包对应序号 4/.test(line)).length, 2);
});

test("持续错配会显示诊断并停止。错角色、损坏库存立即终止", async () => {
  for (const [reply, expectedReads, reason] of [
    [{ ...role(22), __dreamDiagnostic: { requestCmd: READ, responseCmd: "item_openboxresp", requestSeq: 5, resp: 5, matchMode: "resp" } }, 2, /item_openboxresp/],
    [{ ...role(22), __dreamDiagnostic: { requestCmd: OPEN, responseCmd: REPLY, requestSeq: 5, resp: 5 } }, 2, /请求序号 5/],
    [role(22, 99), 1, /角色身份/], [{ role: { roleId: 88 } }, 1, /缺少背包/],
  ]) {
    let reads = 0;
    const r = await task(async cmd => { assert.equal(cmd, READ); reads++; return reply; });
    assert.equal(r.status, "failed"); assert.equal(reads, expectedReads); assert.match(r.details[0], reason);
  }
});

test("只收到旧角色回包时，超时提供本次请求和最近忽略的序号", async () => {
  const r = routed([6], []);
  Object.assign(r.client, { connected: true, socket: { readyState: 1 }, seq: 6 });
  const pending = r.client.sendWithPromise(READ, {}, 10);
  r.recv(6);
  await assert.rejects(pending, error => /请求序号 7，最近忽略 role_getroleinforesp，回包对应序号 6/.test(error.message));
  assert.deepEqual(r.client.sendQueue, []);
});
