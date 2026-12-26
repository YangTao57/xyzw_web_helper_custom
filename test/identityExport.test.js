import test, { after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { reactive, ref, computed } from "vue";
import XLSX from "xlsx-js-style";
import { batchExportIdentities } from "../src/utils/batch/tasksIdentityExport.js";
import { createConnectionSlots } from "../src/utils/batch/connectionSlots.js";
import { fetchIdentityCards } from "../src/utils/identityExport.js";

// Node only exposes a default export for this CommonJS library. Match Vite's namespace
// interop, use its real sheet builder and intercept the final filesystem write.
const writerURL = new URL("../src/utils/identityExcel.js", import.meta.url).href;
const bridge = "data:text/javascript," + encodeURIComponent(
  "import lib from " + JSON.stringify(import.meta.resolve("xlsx-js-style")) +
  "; export const utils = lib.utils; export const writeFile = (...args) => lib.writeFile(...args);"
);
const loader = registerHooks({
  resolve(name, context, next) {
    if (name === "xlsx-js-style" && context.parentURL === writerURL) return { url: bridge, shortCircuit: true };
    return next(name, context);
  },
});
const { exportIdentityExcel } = await import(writerURL);
loader.deregister();
const output = [];
const save = mock.method(XLSX, "writeFile", (book, name, options) => output.push({ book, name, options }));
beforeEach(() => { output.length = 0; });
after(() => save.mock.restore());

const accounts = ["a", "b", "c", "d"].map((id, i) => ({
  id, roleId: 800 + i, server: "一区", name: i < 2 ? "同名" : "账号" + i, token: "private-" + id,
}));
function response(id) {
  const roleId = accounts.find(t => t.id === id).roleId;
  return { role: { roleId, name: "玩家" + id, level: 50, power: 123456789, legacy: { color: 3 },
    gold: 753000, diamond: 21, items: id === "a" ? [{ id: 1001, num: 200 }] : { 1001: 33, 2001: { count: 45 } } } };
}
function setup(ids = ["a", "b", "c"]) {
  const logs = [], notices = [], opened = [], closed = [], queries = [];
  const clients = new Map([["a", { autoReconnectEnabled: true }]]);
  const store = {
    getWebSocketStatus: id => clients.has(id) ? "connected" : "disconnected",
    getWebSocketClient: id => clients.has(id) ? reactive(clients.get(id)) : null,
    async createWebSocketConnection(id) {
      opened.push(id);
      const ws = { autoReconnectEnabled: true };
      clients.set(id, ws);
      return ws;
    },
    async closeWebSocketConnectionAsync(id) {
      await Promise.resolve();
      closed.push(id);
      clients.delete(id);
    },
    async sendMessageWithPromise(id, cmd, args, timeout) {
      queries.push([id, cmd, args, timeout]);
      return h.reply(id);
    },
  };
  const deps = {
    selectedTokens: ref(ids), tokens: ref(accounts.map(a => ({ ...a }))),
    tokenStore: store, isRunning: ref(false), shouldStop: ref(true), progress: ref(null),
    currentRunningTokenId: ref(null), tokenStatus: ref({}), disposed: () => false,
    connectionQueue: createConnectionSlots(), batchSettings: { maxActive: 1, connectionTimeout: 1000 },
    message: Object.fromEntries(["success", "warning", "error"].map(t => [t, line => notices.push([t, line])])),
    addLog: entry => logs.push(entry.message),
  };
  const h = { deps, clients, logs, notices, opened, closed, queries, store, reply: response,
    run: () => batchExportIdentities(deps),
    idle() {
      assert.equal(deps.isRunning.value, false);
      assert.equal(deps.currentRunningTokenId.value, null);
      assert.equal(deps.connectionQueue.active, 0);
      assert.equal(deps.progress.value, null);
    },
  };
  return h;
}

test("selected accounts only, group overlap, duplicate names and a stale ID, with original worksheet content and styling", async () => {
  const h = setup(["c", "a", "c", "removed"]);
  await h.run();
  h.idle();
  assert.deepEqual(h.queries, ["a", "c"].map(id => [id, "role_getroleinfo", {}, 8000]));
  assert.deepEqual(h.opened, ["c"]);
  assert.deepEqual(h.closed, ["c"]);
  assert.equal(h.clients.get("a").autoReconnectEnabled, true);
  assert.equal(h.notices.at(-1)[0], "warning");
  assert.equal(output.length, 1);
  const { book, name, options } = output[0];
  assert.match(name, /^角色身份牌_\d{4}-\d{2}-\d{2}_\d{4}\.xlsx$/);
  assert.deepEqual(book.SheetNames, ["身份牌总览", "角色数据表", "资源长表"]);
  const original = await fetchIdentityCards({ getWebSocketStatus: () => "connected",
    sendMessageWithPromise: async id => response(id) }, accounts);
  exportIdentityExcel(original.results.filter(r => r.角色ID === 800 || r.角色ID === 802));
  assert.deepEqual(book, output[1].book);
  assert.deepEqual(options, output[1].options);
  const data = XLSX.write(book, { ...options, type: "buffer" });
  const sheets = XLSX.read(data, { type: "buffer", cellStyles: true }).Sheets;
  const roles = XLSX.utils.sheet_to_json(sheets.角色数据表);
  assert.equal(Object.keys(roles[0]).length, 32);
  assert.deepEqual(roles.map(r => [r.角色ID, r.招募令]), [[800, 200], [802, 33]]);
  assert.ok(sheets.身份牌总览["!merges"].length);
  assert.equal(XLSX.utils.sheet_to_json(sheets.资源长表).length, 50);
  assert.doesNotMatch(JSON.stringify(book), /private-/);
});

test("empty and stale selections never fall back to all accounts", async () => {
  for (const ids of [[], ["removed"]]) {
    const h = setup(ids);
    await h.run();
    h.idle();
    assert.deepEqual(h.queries, []);
    assert.deepEqual(h.opened, []);
  }
  assert.equal(output.length, 0);
});

test("click snapshots IDs synchronously, rejects overlapping runs, and keeps going after a read timeout", async () => {
  const h = setup();
  h.reply = id => {
    if (id === "b") throw new Error("timeout token=private-b");
    return response(id);
  };
  const task = h.run();
  assert.equal(h.deps.isRunning.value, true);
  h.deps.selectedTokens.value = ["d"];
  await h.run();
  await task;
  h.idle();
  assert.deepEqual(h.queries.map(q => q[0]), ["a", "b", "c"]);
  assert.deepEqual(h.closed, ["b", "c"]);
  assert.equal(output.length, 1);
  assert.deepEqual(XLSX.utils.sheet_to_json(output[0].book.Sheets.角色数据表).map(r => r.角色ID), [800, 802]);
  assert.equal(h.notices.at(-1)[0], "warning");
  assert.doesNotMatch(h.logs.join(" "), /private-/);
  assert.match(h.logs.join(" "), /查询超时/);
});

test("removed account, unexpected role and invalid response do not produce a workbook", async () => {
  const h = setup();
  h.reply = id => {
    if (id === "a") h.deps.tokens.value.splice(1, 1);
    return id === "a" ? response("b") : {};
  };
  await h.run();
  h.idle();
  assert.deepEqual(h.queries.map(q => q[0]), ["a", "c"]);
  assert.equal(h.notices.at(-1)[0], "error");
  assert.equal(output.length, 0);
});

test("stop or unmount prevents the next read and cancels the download even during the last read", async () => {
  for (const unmount of [true, false]) {
    const h = setup(unmount ? ["a", "b"] : ["a", "b", "c"]);
    h.reply = id => {
      if (id === "b") {
        if (unmount) h.deps.disposed = () => true;
        else h.deps.shouldStop.value = true;
      }
      return response(id);
    };
    await h.run();
    h.idle();
    assert.deepEqual(h.queries.map(q => q[0]), ["a", "b"]);
    assert.deepEqual(h.closed, ["b"]);
    assert.equal(h.deps.tokenStatus.value.b, "stopped");
    assert.equal(output.length, 0);
  }
});

test("connection replaced in flight, or never acquired, is not closed by export", async () => {
  const h = setup(["b", "c"]);
  const open = h.store.createWebSocketConnection;
  h.store.createWebSocketConnection = id => id === "b" ? null : open(id);
  h.reply = id => { h.clients.set(id, {}); return response(id); };
  await h.run();
  h.idle();
  assert.deepEqual(h.closed, []);
  assert.deepEqual(h.queries.map(q => q[0]), ["c"]);
  assert.equal(output.length, 0);
});

test("writer failure clears busy state and reports a failed download", async () => {
  const h = setup(["b"]);
  save.mock.mockImplementationOnce(() => { throw new Error("disk"); });
  await h.run();
  h.idle();
  assert.equal(h.deps.tokenStatus.value.b, "failed");
  assert.equal(h.notices.at(-1)[0], "error");
  assert.equal(output.length, 0);
});

test("daily tab uses the manual handler with busy guards, independent of scheduled actions", () => {
  const src = readFileSync(new URL("../src/views/BatchDailyTasks.vue", import.meta.url), "utf8");
  const daily = src.split('name="daily" tab="日常"')[1].split("</n-tab-pane>")[0];
  assert.match(daily, /:disabled="identityExportDisabled"[\s\S]*?@click="handleIdentityExport"/);
  assert.equal(src.match(/batchExportIdentities/g).length, 2);
  const handler = src.slice(src.indexOf("const identityProgress ="), src.indexOf("const { batchRefreshTokens } ="));
  const scope = { ref, computed, selectedTokens: ref([]), createTaskDeps: () => ({}), schedulesDisposed: false,
    batchExportIdentities: () => true };
  const flags = ["isRunning", "autoExecutionActive", "scheduledExecutionActive", "configTransferBusy", "giftPreviewBusy"];
  for (const flag of flags) scope[flag] = ref(false);
  const click = new Function(...Object.keys(scope), handler + ";return handleIdentityExport")(...Object.values(scope));
  assert.equal(click(), undefined);
  scope.selectedTokens.value = ["a"];
  for (const flag of flags) {
    scope[flag].value = true;
    assert.equal(click(), undefined);
    scope[flag].value = false;
  }
  assert.equal(click(), true);
});

test("a connection already being established is borrowed, and a stopped new connection is released", async () => {
  const h = setup(["a", "c", "d"]);
  const state = h.store.getWebSocketStatus;
  let waiting = true;
  h.store.getWebSocketStatus = id => {
    if (id === "a" && waiting) {
      queueMicrotask(() => { waiting = false; });
      return "connecting";
    }
    if (id === "c" && h.clients.has("c")) {
      queueMicrotask(() => { h.deps.shouldStop.value = true; });
      return "connecting";
    }
    return state(id);
  };
  await h.run();
  h.idle();
  assert.deepEqual(h.opened, ["c"]);
  assert.deepEqual(h.closed, ["c"]);
  assert.deepEqual(h.queries.map(q => q[0]), ["a"]);
  assert.equal(h.clients.get("a").autoReconnectEnabled, true);
  assert.equal(output.length, 0);
});

test("failed connection releases its reserved slot, existing reservations remain untouched", async () => {
  const h = setup(["b", "c"]);
  const open = h.store.createWebSocketConnection;
  h.store.createWebSocketConnection = id => {
    if (id === "b") throw new Error("unexpected private-b");
    return open(id);
  };
  await h.run();
  h.idle();
  assert.deepEqual(h.closed, ["c"]);
  assert.equal(output.length, 1);
  assert.doesNotMatch(h.logs.join(" "), /private-b/);
  h.deps.connectionQueue.reserve("other");
  await h.run();
  assert.equal(h.deps.connectionQueue.has("other"), true);
  assert.equal(output.length, 1);
  assert.deepEqual(h.queries.map(q => q[0]), ["c"]);
});
