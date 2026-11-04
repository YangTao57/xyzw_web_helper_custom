import test from "node:test";
import assert from "node:assert/strict";
import {
  chooseApexMajority,
  createTasksApex,
  getApexPendingClaims,
  isApexGroupAlreadyGuessed,
  normalizeApexScheduleId,
} from "../src/utils/batch/tasksApex.js";

const team = (teamId, cheerCnt, voteCnt = 0, name = teamId) => ({ teamId, cheerCnt, voteCnt, name });

function makeHarness({ scheduleId = 153, guessMap = {}, guessClaimMap = {}, pages = {} } = {}) {
  const state = {
    guessMap: structuredClone(guessMap),
    guessClaimMap: structuredClone(guessClaimMap),
  };
  const calls = [];
  const logs = [];
  const tokenStatus = { value: {} };
  const deps = {
    selectedTokens: { value: ["account-1"] },
    tokens: { value: [{ id: "account-1", name: "测试账号" }] },
    tokenStatus,
    isRunning: { value: false },
    shouldStop: { value: false },
    ensureConnection: async () => {},
    releaseConnectionSlot: () => {},
    connectionQueue: { active: 0 },
    batchSettings: { maxActive: 1 },
    tokenStore: {
      sendMessageWithPromise: async (_tokenId, cmd, params) => {
        calls.push({ cmd, params: structuredClone(params) });
        if (cmd === "apex_getroleinfo") return { apexRoleInfo: structuredClone(state) };
        if (cmd === "apex_guessclaim") {
          state.guessClaimMap[String(params.scheduleId)] ||= {};
          state.guessClaimMap[String(params.scheduleId)][params.teamId] = true;
          return { reward: [{ type: 3, itemId: 16002, value: 4, ext: 0 }] };
        }
        if (cmd === "apex_getguesslist") {
          return structuredClone(pages[params.idx] || { apexGuessList: [], last: true });
        }
        if (cmd === "apex_guess") {
          state.guessMap[String(scheduleId)] ||= [];
          state.guessMap[String(scheduleId)].push(params.teamId);
          return { newGuessCnt: 360000 };
        }
        throw new Error(`unexpected command: ${cmd}`);
      },
      closeWebSocketConnection: () => {},
    },
    addLog: entry => logs.push(entry),
    message: { success: () => {} },
    currentRunningTokenId: { value: null },
    wait: async () => {},
  };
  return { deps, calls, logs, state, tokenStatus };
}

test("normalizeApexScheduleId rejects empty, invalid and non-positive values", () => {
  assert.equal(normalizeApexScheduleId(null), null);
  assert.equal(normalizeApexScheduleId(""), null);
  assert.equal(normalizeApexScheduleId("abc"), null);
  assert.equal(normalizeApexScheduleId(0), null);
  assert.equal(normalizeApexScheduleId("153"), 153);
});

test("pending claims include only false, non-underscore team IDs", () => {
  assert.deepEqual(
    getApexPendingClaims({
      "152": {
        A10000409: false,
        _A10000182: false,
        A10000157: true,
        A10000024: false,
      },
      "151": { A10000116: false },
    }),
    [
      { scheduleId: 151, teamId: "A10000116" },
      { scheduleId: 152, teamId: "A10000024" },
      { scheduleId: 152, teamId: "A10000409" },
    ],
  );
});

test("majority selection uses cheerCnt, not voteCnt, and returns support share", () => {
  const left = team("left", 10, 99999);
  const right = team("right", 90, 1);
  const result = chooseApexMajority(left, right);
  assert.equal(result.team.teamId, "right");
  assert.equal(result.share, 90);
  assert.equal(chooseApexMajority(team("a", 5), team("b", 5)), null);
  assert.equal(chooseApexMajority(team("a", null), team("b", 5)), null);
});

test("any existing pick in a match means skip the whole match", () => {
  assert.equal(isApexGroupAlreadyGuessed([team("a", 1), team("b", 9)], new Set(["a"])), true);
  assert.equal(isApexGroupAlreadyGuessed([team("a", 1), team("b", 9)], new Set()), false);
});

test("claims history first, guesses majority, confirms both by readback, and stops at last=true", async () => {
  const h = makeHarness({
    scheduleId: 153,
    guessClaimMap: { "152": { A10000409: false, _A10000182: false, A10000157: true } },
    pages: {
      0: {
        apexGuessList: [[team("A", 10, 9999, "少数方"), team("B", 90, 1, "多数方")]],
        last: true,
      },
    },
  });
  await createTasksApex(h.deps).batchApexGuess(153);

  const commands = h.calls.map(call => call.cmd);
  assert.deepEqual(commands.filter(cmd => cmd === "apex_guessclaim"), ["apex_guessclaim"]);
  assert.equal(commands.indexOf("apex_guessclaim") < commands.indexOf("apex_getguesslist"), true);
  assert.equal(h.calls.some(call => call.cmd === "apex_guess" && call.params.teamId === "B"), true);
  assert.equal(h.calls.some(call => call.cmd === "apex_guess" && call.params.teamId === "A"), false);
  assert.equal(h.calls.some(call => call.cmd === "apex_getguesslist" && call.params.idx === 5), false);
  assert.equal(h.state.guessClaimMap["152"].A10000409, true);
  assert.deepEqual(h.state.guessMap["153"], ["B"]);
  assert.equal(h.tokenStatus.value["account-1"], "completed");
});

test("a previously guessed side skips the match instead of betting on its opponent", async () => {
  const h = makeHarness({
    scheduleId: 153,
    guessMap: { "153": ["A"] },
    pages: { 0: { apexGuessList: [[team("A", 10), team("B", 90)]], last: true } },
  });
  await createTasksApex(h.deps).batchApexGuess(153);
  assert.equal(h.calls.some(call => call.cmd === "apex_guess"), false);
});

test("without a confirmed schedule ID, only pending rewards are processed; no fallback to 46", async () => {
  const h = makeHarness({
    guessClaimMap: { "152": { A10000409: false } },
    pages: { 0: { apexGuessList: [[team("A", 1), team("B", 2)]], last: true } },
  });
  await createTasksApex(h.deps).batchApexGuess(null);
  assert.equal(h.calls.some(call => call.cmd === "apex_guessclaim"), true);
  assert.equal(h.calls.some(call => call.cmd === "apex_getguesslist"), false);
  assert.equal(h.calls.some(call => call.cmd === "apex_guess"), false);
  assert.equal(h.calls.some(call => call.cmd === "apex_getguesslist" && call.params.scheduleId === 46), false);
});

test("claim readback failure aborts new guesses instead of using stale role state", async () => {
  const h = makeHarness({
    guessClaimMap: { "152": { A10000409: false } },
    pages: { 0: { apexGuessList: [[team("A", 1), team("B", 2)]], last: true } },
  });
  const originalSend = h.deps.tokenStore.sendMessageWithPromise;
  let roleReads = 0;
  h.deps.tokenStore.sendMessageWithPromise = async (...args) => {
    if (args[1] === "apex_getroleinfo" && ++roleReads === 2) throw new Error("readback timeout");
    return originalSend(...args);
  };
  await createTasksApex(h.deps).batchApexGuess(153);
  assert.equal(h.calls.some(call => call.cmd === "apex_getguesslist"), false);
  assert.equal(h.calls.some(call => call.cmd === "apex_guess"), false);
});

test("a repeated run skips already claimed rewards and already guessed matches", async () => {
  const h = makeHarness({
    scheduleId: 153,
    guessClaimMap: { "152": { A10000409: false } },
    pages: { 0: { apexGuessList: [[team("A", 1), team("B", 9)]], last: true } },
  });
  const task = createTasksApex(h.deps);
  await task.batchApexGuess(153);
  const firstClaimCount = h.calls.filter(call => call.cmd === "apex_guessclaim").length;
  const firstGuessCount = h.calls.filter(call => call.cmd === "apex_guess").length;
  await task.batchApexGuess(153);
  assert.equal(firstClaimCount, 1);
  assert.equal(firstGuessCount, 1);
  assert.equal(h.calls.filter(call => call.cmd === "apex_guessclaim").length, 1);
  assert.equal(h.calls.filter(call => call.cmd === "apex_guess").length, 1);
});
