import { isInCurrentWeek, sleep } from "@/utils/base";
import { gameLogger } from "@/utils/logger";
import { findAnswer } from "@/utils/studyQuestionsFromJSON";
import { taskErrorResult } from "@/utils/batch/taskResult.js";
import type { EVM, XyzwSession } from ".";

const getStudyState = (body: any) => {
  const roots = [body?._rawData, body?.data, body];
  for (const root of roots) {
    const candidates = [root?.role?.study, root?.data?.role?.study];
    for (const study of candidates) {
      if (study && typeof study === "object") return study;
    }
  }
  return null;
};

const getTaskCompleteMap = (study: any) => {
  const value = study?.taskComplete;
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
};

const mergeTaskComplete = (target: any, study: any) => {
  const map = getTaskCompleteMap(study);
  if (!map) return false;
  let hasRecognizedState = false;
  for (let rewardId = 1; rewardId <= 10; rewardId++) {
    const key = String(rewardId);
    const value = map[key];
    if (value === "yes" || value === "not" || value === "claimed") {
      target[key] = value;
      hasRecognizedState = true;
    }
  }
  return hasRecognizedState;
};

const getClaimableRewardIds = (taskComplete: any, hasEvidence: boolean) => {
  if (!hasEvidence || !taskComplete || typeof taskComplete !== "object") return null;
  const values = Array.from({ length: 10 }, (_, index) => taskComplete[String(index + 1)]);
  if (!values.some((value) => value === "yes" || value === "not" || value === "claimed")) return null;
  return Array.from({ length: 10 }, (_, index) => index + 1)
    .filter((rewardId) => taskComplete[String(rewardId)] === "yes");
};

const getClaimedRewardIds = (taskComplete: any) => {
  if (!taskComplete || typeof taskComplete !== "object") return [];
  return Array.from({ length: 10 }, (_, index) => index + 1)
    .filter((rewardId) => taskComplete[String(rewardId)] === "claimed");
};

// Only bounded numeric/state summaries are emitted; never log role/token/question text.
const studySnapshot = (body: any, taskCompleteOverride?: any) => {
  const study = getStudyState(body);
  if (!study) return "缺失";
  const parts: string[] = [];
  for (const key of ["id", "beginTime", "maxCorrectNum", "totRightNum", "totCplTaskNum"]) {
    const value = study[key];
    if (typeof value === "number" && Number.isFinite(value)) parts.push(`${key}=${value}`);
  }
  const hasOverrideState = taskCompleteOverride && typeof taskCompleteOverride === "object"
    && Object.values(taskCompleteOverride).some((value) => value === "yes" || value === "not" || value === "claimed");
  const taskComplete = hasOverrideState ? taskCompleteOverride : getTaskCompleteMap(study);
  if (taskComplete) {
    const states = Array.from({ length: 10 }, (_, index) => taskComplete[String(index + 1)]);
    parts.push(`奖励=可领${states.filter((value) => value === "yes").length}/已领${states.filter((value) => value === "claimed").length}/未达${states.filter((value) => value === "not").length}`);
  }
  if (Array.isArray(study.question)) {
    const states = study.question.map((question: any) => question?.state);
    parts.push(`题目=正确${states.filter((value: string) => value === "right").length}/错误${states.filter((value: string) => value === "wrong").length}/未答${states.filter((value: string) => value === "init").length}`);
  }
  return parts.join(",") || "无已识别状态";
};

const studyErrors = (lines: string[]) => {
  const groups = new Map<string, string[]>();
  for (const line of lines) {
    const match = /^奖励 (\d+)：(.*)$/.exec(line);
    const reason = match ? match[2] : line;
    const ids = groups.get(reason) || [];
    if (match) ids.push(match[1]);
    groups.set(reason, ids);
  }
  return [...groups].map(([reason, ids]) => ids.length ? `奖励[${ids.join(",")}]：${reason}` : reason);
};

const answerSummary = (state: any) =>
  `答题请求已响应 ${state.answeredCount}/${state.questionCount}（不代表全对；服务器判定正确${state.correctCount}、错误${state.wrongCount}、未确认${state.unverifiedAnswerCount}；未匹配${state.unknownCount}）`;

const buildStudyDetail = (state: any, claimSummary = "", finalSnapshot = "未查询") => [
  answerSummary(state),
  claimSummary,
  ...studyErrors(state.errors),
  ...studyErrors(state.warnings),
  `学习前[${state.before}]；答题后[${state.afterAnswer || "未查询"}]；最终[${finalSnapshot}]；未自动重试`,
].filter(Boolean).join("；");

const updateAnswerCountsFromStudy = (state: any, study: any) => {
  if (!Array.isArray(study?.question) || !state.answeredQuestionIds.length) return;
  const byId = new Map(study.question.map((question: any) => [String(question?.id), question?.state]));
  let right = 0;
  let wrong = 0;
  for (const id of state.answeredQuestionIds) {
    const questionState = byId.get(String(id));
    if (questionState === "right") right++;
    else if (questionState === "wrong") wrong++;
  }
  state.correctCount = right;
  state.wrongCount = wrong;
  state.unverifiedAnswerCount = Math.max(0, state.answeredQuestionIds.length - right - wrong);
};

export const StudyPlugin = ({ onSome, $emit }: EVM) => {
  onSome(["study", "studyresp", "study_startgame", "study_startgameresp"], async (data: XyzwSession) => {
    const { body, gameData, client, tokenId } = data;
    const states = gameData.value.studyStatuses ||= {};
    if (states[tokenId]?.cancelled || states[tokenId]?.isAnswering) return;
    const state = states[tokenId] = {
      isAnswering: true,
      questionCount: 0,
      answeredCount: 0,
      correctCount: 0,
      wrongCount: 0,
      unverifiedAnswerCount: 0,
      unknownCount: 0,
      answeredQuestionIds: [] as Array<number | string>,
      status: "answering",
      timestamp: Date.now(),
      cancelled: false,
      errors: [] as string[],
      warnings: [] as string[],
      taskCompleteObserved: {} as Record<string, string>,
      hasTaskCompleteEvidence: false,
      claimableRewardIds: null as number[] | null,
      claimAttempts: 0,
      claimed: 0,
      claimedBefore: [] as number[],
      confirmedClaimed: [] as number[],
      detail: "",
      before: studySnapshot(body),
      afterAnswer: "",
    };
    // Legacy single-account UI projection; batch execution reads only studyStatuses[tokenId].
    gameData.value.studyStatus = state;
    state.hasTaskCompleteEvidence = mergeTaskComplete(state.taskCompleteObserved, getStudyState(body));

    try {
      const questions = body?.questionList;
      const studyId = body?.role?.study?.id;
      if (!Array.isArray(questions)) {
        state.status = "warning";
        state.detail = "答题结果待核验：未收到题目列表";
        return;
      }
      if (!questions.length) {
        state.status = "skipped";
        state.detail = "题目列表为空，无需答题";
        return;
      }
      if (!studyId || !client) {
        state.status = "warning";
        state.detail = "答题结果待核验：缺少学习 ID 或连接";
        return;
      }

      state.questionCount = questions.length;
      for (let index = 0; index < questions.length; index++) {
        if (state.cancelled) {
          state.status = "stopped";
          state.detail = "手动停止";
          return;
        }
        const question = questions[index];
        if (!question?.id || typeof question.question !== "string" || !question.question.trim()) {
          state.unknownCount++;
          state.warnings.push(`第 ${index + 1} 题字段不完整，未提交`);
          continue;
        }

        const answer = await findAnswer(question.question);
        if (!Number.isInteger(answer) || answer < 1 || answer > 4) {
          state.unknownCount++;
          state.warnings.push(`第 ${index + 1} 题无唯一有效答案，未提交`);
          continue;
        }
        if (state.cancelled) {
          state.status = "stopped";
          state.detail = "手动停止";
          return;
        }

        try {
          const response = await client.sendWithPromise(
            "study_answer",
            { id: studyId, option: [answer], questionId: [question.id] },
            5000,
          );
          state.answeredCount++;
          state.answeredQuestionIds.push(question.id);
          const responseStudy = getStudyState(response);
          state.hasTaskCompleteEvidence = mergeTaskComplete(state.taskCompleteObserved, responseStudy)
            || state.hasTaskCompleteEvidence;
          const responseQuestion = Array.isArray(responseStudy?.question)
            ? responseStudy.question.find((item: any) => String(item?.id) === String(question.id))
            : null;
          if (responseQuestion?.state === "right") state.correctCount++;
          else if (responseQuestion?.state === "wrong") state.wrongCount++;
          else state.unverifiedAnswerCount++;
        } catch (error) {
          const result = taskErrorResult(error, state.answeredCount > 0);
          (result.status === "warning" ? state.warnings : state.errors)
            .push(`题目 ${index + 1}：${result.detail}`);
          // A failed/unknown answer request is not replayed; stop this answer sequence.
          break;
        }
        await sleep(300);
      }

      if (state.cancelled) {
        state.status = "stopped";
        state.detail = "手动停止";
        return;
      }
      await sleep(1500);
      if (state.cancelled) {
        state.status = "stopped";
        state.detail = "手动停止";
        return;
      }

      let readback: any;
      try {
        readback = await client.sendWithPromise("role_getroleinfo", {}, 5000);
      } catch (error) {
        const result = taskErrorResult(error, state.answeredCount > 0);
        (result.status === "warning" ? state.warnings : state.errors)
          .push(`答题后状态读取：${result.detail}`);
        state.status = state.errors.length
          ? (state.answeredCount > 0 ? "partial" : "failed")
          : "warning";
        state.detail = buildStudyDetail(state, "未读取到领奖条件，未发送领奖请求");
        return;
      }

      const study = getStudyState(readback);
      state.hasTaskCompleteEvidence = mergeTaskComplete(state.taskCompleteObserved, study)
        || state.hasTaskCompleteEvidence;
      state.afterAnswer = studySnapshot(readback, state.taskCompleteObserved);
      updateAnswerCountsFromStudy(state, study);
      const claimableRewardIds = getClaimableRewardIds(
        state.taskCompleteObserved,
        state.hasTaskCompleteEvidence,
      );
      if (claimableRewardIds === null) {
        state.warnings.push("答题后未读取到 taskComplete 奖励状态，未发送领奖请求");
        state.status = state.errors.length
          ? (state.answeredCount > 0 ? "partial" : "failed")
          : "warning";
        state.detail = buildStudyDetail(state, "领奖未发送（服务器领奖状态不可核验）");
        return;
      }

      state.claimableRewardIds = claimableRewardIds;
      state.claimedBefore = getClaimedRewardIds(state.taskCompleteObserved);
      if (!claimableRewardIds.length) {
        if (state.claimedBefore.length !== 10) {
          state.warnings.push("服务器未标记可领取奖励（taskComplete 无 yes），未发送领奖请求");
        }
        state.status = state.errors.length
          ? (state.answeredCount > 0 ? "partial" : "failed")
          : state.warnings.length
            ? "warning"
            : "completed";
        const reason = state.claimedBefore.length === 10
          ? "奖励已全部领取（10/10），未重复请求"
          : "未发现可领取奖励，未发送领奖请求";
        state.detail = buildStudyDetail(state, reason, state.afterAnswer);
        return;
      }

      $emit.emit("I-study-week-forward", data);
    } catch (error) {
      const result = taskErrorResult(error, state.answeredCount > 0);
      (result.status === "warning" ? state.warnings : state.errors).push(result.detail);
      state.status = state.errors.length
        ? (state.answeredCount > 0 ? "partial" : "failed")
        : "warning";
      state.detail = buildStudyDetail(state, "领奖条件读取失败，未发送领奖请求");
    } finally {
      if (state.status !== "answering" && state.status !== "claiming_rewards") {
        state.isAnswering = false;
      }
    }
  });

  onSome(["I-study"], (data: XyzwSession) => {
    const study = data.body?.role?.study;
    if (!study) return;
    const isCompleted = study.maxCorrectNum >= 10 && isInCurrentWeek(study.beginTime * 1000);
    const status = data.gameData.value.studyStatus ||= {};
    Object.assign(status, { thisWeek: isCompleted, isCompleted, maxCorrectNum: study.maxCorrectNum });
  });

  onSome(["I-study-week-forward"], async (data: XyzwSession) => {
    const state = data.gameData.value.studyStatuses?.[data.tokenId];
    if (!state || state.cancelled || state.status !== "answering") return;
    const rewardIds = Array.isArray(state.claimableRewardIds) ? state.claimableRewardIds : [];
    if (!rewardIds.length) {
      state.status = state.warnings.length ? "warning" : "completed";
      state.isAnswering = false;
      return;
    }

    state.status = "claiming_rewards";
    try {
      for (const rewardId of rewardIds) {
        if (state.cancelled) break;
        try {
          if (!data.client) throw new Error("答题领奖连接不可用");
          state.claimAttempts++;
          const claimResponse = await data.client.sendWithPromise("study_claimreward", { rewardId }, 5000);
          state.hasTaskCompleteEvidence = mergeTaskComplete(
            state.taskCompleteObserved,
            getStudyState(claimResponse),
          ) || state.hasTaskCompleteEvidence;
          state.claimed++;
        } catch (error) {
          const result = taskErrorResult(error);
          (result.status === "warning" ? state.warnings : state.errors)
            .push(`奖励 ${rewardId}：${result.detail}`);
          // A claim failure is not retried and remaining rewards are not spammed blindly.
          break;
        }
        await sleep(200);
      }

      let after = "未查询";
      let finalStudy: any = null;
      if (!state.cancelled && data.client) {
        try {
          const finalBody = await data.client.sendWithPromise("role_getroleinfo", {}, 5000);
          finalStudy = getStudyState(finalBody);
          state.hasTaskCompleteEvidence = mergeTaskComplete(
            state.taskCompleteObserved,
            finalStudy,
          ) || state.hasTaskCompleteEvidence;
          after = studySnapshot(finalBody, state.taskCompleteObserved);
          if (state.hasTaskCompleteEvidence) {
            state.confirmedClaimed = rewardIds.filter((rewardId: number) =>
              state.taskCompleteObserved[String(rewardId)] === "claimed");
          } else {
            state.warnings.push("领奖后未读取到 taskComplete，奖励到账状态待核验");
          }
        } catch (error) {
          const result = taskErrorResult(error);
          (result.status === "warning" ? state.warnings : state.errors)
            .push(`领奖后状态读取：${result.detail}`);
          after = `读回失败:${result.detail}`;
        }
      }

      const notAttempted = Math.max(0, rewardIds.length - state.claimAttempts);
      const claimSummary = `领奖成功响应 ${state.claimed}/${rewardIds.length}（尝试${state.claimAttempts}，回读确认已领${state.confirmedClaimed.length}，未发送${notAttempted}）`;
      if (state.claimed > state.confirmedClaimed.length) {
        state.warnings.push(`领奖成功响应 ${state.claimed} 项，但最终状态仅确认 ${state.confirmedClaimed.length} 项`);
      }
      const finalStatus = state.cancelled
        ? "stopped"
        : state.errors.length
          ? (state.answeredCount > 0 || state.claimed > 0 ? "partial" : "failed")
          : state.warnings.length
            ? "warning"
            : "completed";
      state.detail = buildStudyDetail(state, claimSummary, after);
      state.status = finalStatus;
      gameLogger.info(`答题结束: ${data.tokenId} ${state.status}`);
    } finally {
      state.isAnswering = false;
    }
  });
};
