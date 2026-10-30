import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as ts from "typescript";
import { taskErrorResult } from "../src/utils/batch/taskResult.js";

const answerRows = JSON.parse(readFileSync(new URL("../public/answer.json", import.meta.url), "utf8"));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => ({
  ok: true,
  headers: { get: () => "application/json" },
  json: async () => answerRows,
});
const questionsModule = await import("../src/utils/studyQuestionsFromJSON.js?study-flow-test");
await questionsModule.loadQuestionsData();
globalThis.fetch = originalFetch;

const studySource = readFileSync(new URL("../src/stores/events/study.ts", import.meta.url), "utf8")
  .replace(/^import\s[\s\S]*?from\s*["'][^"']+["'];\s*/gm, "")
  .replace("export const StudyPlugin", "const StudyPlugin");
const transpiledStudy = ts.transpileModule(studySource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const createStudyPlugin = new Function(
  "isInCurrentWeek",
  "sleep",
  "gameLogger",
  "findAnswer",
  "taskErrorResult",
  `${transpiledStudy}\nreturn StudyPlugin;`,
);

const captureQuestions = [
  "《咸鱼之王》中，「咸王梦境」玩法在通关1000关后开放？",
  "《三国演义》中，「怒打督邮」的是张飞。",
  "《咸鱼之王》中，装备中的坐骑会为咸将提供防御加成？",
  "《咸鱼之王》中，「黑市」每日0点自动刷新商品？",
  "《咸鱼之王》中，「邮件」最长保存30天。",
  "《咸鱼之王》中，玩家每次占领「盐罐」会消耗10点「能量」",
  "《咸鱼之王》中，「咸王梦境」周二会开放。",
  "《咸鱼之王》中，「灯神挑战」内分为四个阵营？",
  "《咸鱼之王》中，副本「每日咸王考验」累计伤害奖励上限为1亿？",
  "《咸鱼之王》中，「军团币」可以用于升级「俱乐部科技」？",
];
const captureAnswers = [1, 1, 2, 1, 1, 1, 2, 1, 2, 1];

test("answer.json contains 581 usable unique questions and matches the supplied 10-question capture", async () => {
  assert.equal(answerRows.length, 583);
  assert.equal(await questionsModule.getQuestionCount(), 581);
  for (let index = 0; index < captureQuestions.length; index++) {
    assert.equal(await questionsModule.findAnswer(captureQuestions[index]), captureAnswers[index], `question ${index + 1}`);
  }
});

test("answer matching is exact after NFKC/whitespace normalization and rejects ambiguity", () => {
  const { matchQuestion, findAnswerInQuestions } = questionsModule;
  assert.equal(matchQuestion("甲　题目？", "甲 题目？"), true);
  assert.equal(matchQuestion("甲题", "甲题？"), false);
  assert.equal(findAnswerInQuestions("题目A？", [
    { name: "题目A？", value: 2 },
    { name: " 题目A？ ", value: 2 },
  ]), 2);
  assert.equal(findAnswerInQuestions("题目A？", [
    { name: "题目A？", value: 1 },
    { name: "题目A？", value: 2 },
  ]), null);
  assert.equal(findAnswerInQuestions("题目A？", [{ name: "题目A？", value: 0 }]), null);
});

function createHarness({
  findAnswer = async (question) => question.includes("unknown") ? null : 1,
  answerFailureAt = null,
  claimFailureAt = null,
  omitTaskComplete = false,
  partialReadback = true,
} = {}) {
  const questions = Array.from({ length: 10 }, (_, index) => ({
    id: index + 1,
    question: `question-${index + 1}`,
  }));
  const taskComplete = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [String(index + 1), "not"]));
  const questionStates = questions.map((question) => ({ id: question.id, state: "init" }));
  const calls = [];
  const handlers = new Map();
  const pending = [];
  let correct = 0;

  const snapshot = (taskCompleteData = { ...taskComplete }) => ({
    id: 1,
    beginTime: 1793324629,
    maxCorrectNum: correct,
    totRightNum: correct,
    totCplTaskNum: correct,
    question: questionStates.map((question) => ({ ...question })),
    ...(omitTaskComplete ? {} : { taskComplete: taskCompleteData }),
  });

  const client = {
    async sendWithPromise(cmd, params = {}) {
      calls.push({ cmd, params: structuredClone(params) });
      if (cmd === "study_answer") {
        const questionId = params.questionId?.[0];
        if (questionId === answerFailureAt) {
          throw Object.assign(new Error("服务器错误: 400340 - 未知错误"), { code: 400340 });
        }
        const index = questions.findIndex((question) => question.id === questionId);
        if (index >= 0) {
          questionStates[index].state = "right";
          taskComplete[String(index + 1)] = "yes";
          correct++;
        }
        return { role: { study: snapshot({ [String(index + 1)]: "yes" }) } };
      }
      if (cmd === "role_getroleinfo") {
        const key = String(questions.length);
        const data = partialReadback ? { [key]: taskComplete[key] } : { ...taskComplete };
        return { role: { study: snapshot(data) } };
      }
      if (cmd === "study_claimreward") {
        const rewardId = params.rewardId;
        if (rewardId === claimFailureAt) {
          throw Object.assign(new Error("服务器错误: 3100060 - 未知错误"), { code: 3100060 });
        }
        taskComplete[String(rewardId)] = "claimed";
        return { role: { study: snapshot({ [String(rewardId)]: "claimed" }) }, reward: [{ rewardId }] };
      }
      throw new Error(`unexpected command: ${cmd}`);
    },
  };

  const onSome = (events, listener) => {
    for (const event of events) {
      const list = handlers.get(event) || [];
      list.push(listener);
      handlers.set(event, list);
    }
  };
  const $emit = {
    emit(event, data) {
      const list = handlers.get(event) || [];
      for (const listener of list) {
        const result = listener(data);
        if (result && typeof result.then === "function") pending.push(result);
      }
      return list.length > 0;
    },
  };
  const gameData = { value: {} };
  const data = {
    body: {
      questionList: questions.map((question) => ({ ...question })),
      role: { study: {
        id: 1,
        beginTime: 1793324629,
        ...(omitTaskComplete ? {} : { taskComplete: { ...taskComplete } }),
      } },
    },
    gameData,
    client,
    tokenId: "TEST",
  };
  const plugin = createStudyPlugin(
    () => true,
    async () => {},
    { info() {} },
    findAnswer,
    taskErrorResult,
  );
  plugin({ onSome, $emit });

  return {
    calls,
    data,
    async run() {
      await handlers.get("studyresp")[0](data);
      while (pending.length) await Promise.all(pending.splice(0));
      return gameData.value.studyStatuses.TEST;
    },
  };
}

test("normal flow answers and claims only server-marked eligible rewards", async () => {
  const harness = createHarness();
  const state = await harness.run();
  assert.equal(state.status, "completed");
  assert.equal(state.answeredCount, 10);
  assert.equal(state.correctCount, 10);
  assert.equal(state.claimAttempts, 10);
  assert.equal(state.claimed, 10);
  assert.equal(state.confirmedClaimed.length, 10);
  assert.equal(state.claimableRewardIds.length, 10);
  const answerCalls = harness.calls.filter((call) => call.cmd === "study_answer");
  assert.equal(answerCalls.length, 10);
  assert.equal(answerCalls.every((call) => call.params.questionId?.length === 1 && call.params.option?.length === 1), true);
  assert.equal(harness.calls.filter((call) => call.cmd === "study_claimreward").length, 10);
  assert.equal(harness.calls.some((call) => call.cmd === "study_setskin" || call.cmd === "system_custom"), false);
});

test("unknown questions are not submitted with a default option; only yes rewards are claimed", async () => {
  const harness = createHarness({
    findAnswer: async (question) => question === "question-10" ? null : 1,
  });
  const state = await harness.run();
  assert.equal(state.status, "warning");
  assert.equal(state.answeredCount, 9);
  assert.equal(state.unknownCount, 1);
  assert.equal(harness.calls.filter((call) => call.cmd === "study_answer").length, 9);
  const claimedIds = harness.calls.filter((call) => call.cmd === "study_claimreward").map((call) => call.params.rewardId);
  assert.deepEqual(claimedIds, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.match(state.detail, /无唯一有效答案，未提交/);
});

test("study_answer 400340 stops the answer sequence, reads progress, and does not blindly claim", async () => {
  const harness = createHarness({ answerFailureAt: 1 });
  const state = await harness.run();
  assert.equal(state.status, "failed");
  assert.equal(harness.calls.filter((call) => call.cmd === "study_answer").length, 1);
  assert.equal(harness.calls.filter((call) => call.cmd === "role_getroleinfo").length, 1);
  assert.equal(harness.calls.filter((call) => call.cmd === "study_claimreward").length, 0);
  assert.match(state.detail, /400340/);
});

test("first study_claimreward 3100060 stops remaining claim requests without retry", async () => {
  const harness = createHarness({ claimFailureAt: 1 });
  const state = await harness.run();
  assert.equal(state.status, "partial");
  assert.equal(state.answeredCount, 10);
  assert.equal(state.claimAttempts, 1);
  assert.equal(state.claimed, 0);
  assert.equal(harness.calls.filter((call) => call.cmd === "study_claimreward").length, 1);
  assert.match(state.detail, /3100060/);
  assert.match(state.detail, /未发送9/);
});

test("missing taskComplete readback prevents reward requests", async () => {
  const harness = createHarness({ omitTaskComplete: true });
  const state = await harness.run();
  assert.equal(state.status, "warning");
  assert.equal(state.answeredCount, 10);
  assert.equal(harness.calls.filter((call) => call.cmd === "study_claimreward").length, 0);
  assert.match(state.detail, /未发送领奖请求/);
});
