import { isInCurrentWeek, sleep } from "@/utils/base";
import { gameLogger } from "@/utils/logger";
import { findAnswer } from "@/utils/studyQuestionsFromJSON";
import { taskErrorResult } from "@/utils/batch/taskResult.js";
import type { EVM, XyzwSession } from ".";

// Only bounded numeric study state; never emit role/token/question text.
const studySnapshot = (body: any) => {
  const study = (body?._rawData ?? body?.data ?? body)?.role?.study;
  if (!study || typeof study !== 'object') return '缺失';
  return Object.entries(study).filter(([key, value]) =>
    /^(?:id|beginTime|maxCorrectNum|correctNum|answerNum|reward|rewards|rewardState|claimState)$/.test(key)
    && typeof value === 'number' && Number.isFinite(value))
    .slice(0, 8).map(([key, value]) => `${key}=${value}`).join(',') || '无已识别数值';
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
  return [...groups].map(([reason, ids]) => ids.length ? `奖励[${ids.join(',')}]：${reason}` : reason);
};

export const StudyPlugin = ({ onSome, $emit }: EVM) => {
  onSome(['study', 'studyresp', 'study_startgame', 'study_startgameresp'], async (data: XyzwSession) => {
    const { body, gameData, client, tokenId } = data;
    const states = gameData.value.studyStatuses ||= {};
    if (states[tokenId]?.cancelled || states[tokenId]?.isAnswering) return;
    const state = states[tokenId] = {
      isAnswering: true, questionCount: 0, answeredCount: 0, status: 'answering',
      timestamp: Date.now(), cancelled: false, errors: [] as string[], warnings: [] as string[],
      claimed: 0, detail: '', before: studySnapshot(body),
    };
    // Legacy single-account UI projection; batch execution reads only studyStatuses[tokenId].
    gameData.value.studyStatus = state;
    try {
      const questions = body?.questionList;
      const studyId = body?.role?.study?.id;
      if (!Array.isArray(questions)) {
        state.status = 'warning'; state.detail = '答题结果待核验：未收到题目列表'; return;
      }
      if (!questions.length) {
        state.status = 'skipped'; state.detail = '题目列表为空，无需答题'; return;
      }
      if (!studyId || !client) {
        state.status = 'warning'; state.detail = '答题结果待核验：缺少学习 ID 或连接'; return;
      }
      state.questionCount = questions.length;
      for (const question of questions) {
        if (state.cancelled) { state.status = 'stopped'; state.detail = '手动停止'; return; }
        if (!question?.id || typeof question.question !== 'string') {
          state.status = 'warning'; state.detail = '答题结果待核验：题目字段不完整'; return;
        }
        let answer = await findAnswer(question.question);
        if (answer === null) {
          answer = 1;
          state.warnings.push(`第 ${state.answeredCount + 1} 题无匹配答案，使用默认选项`);
        }
        if (state.cancelled) { state.status = 'stopped'; state.detail = '手动停止'; return; }
        await client.sendWithPromise('study_answer', { id: studyId, option: [answer], questionId: [question.id] }, 5000);
        state.answeredCount++;
        await sleep(300);
      }
      await sleep(1500);
      if (state.cancelled) { state.status = 'stopped'; state.detail = '手动停止'; return; }
      $emit.emit('I-study-week-forward', data);
    } catch (error) {
      const result = taskErrorResult(error, state.answeredCount > 0);
      state.status = result.status; state.detail = `study_answer；已响应${state.answeredCount}/${state.questionCount}；${result.detail}；学习前[${state.before}]`;
    } finally {
      if (state.status !== 'answering' && state.status !== 'claiming_rewards') state.isAnswering = false;
    }
  });

  onSome(['I-study'], (data: XyzwSession) => {
    const study = data.body?.role?.study;
    if (!study) return;
    const isCompleted = study.maxCorrectNum >= 10 && isInCurrentWeek(study.beginTime * 1000);
    const status = data.gameData.value.studyStatus ||= {};
    Object.assign(status, { thisWeek: isCompleted, isCompleted, maxCorrectNum: study.maxCorrectNum });
  });

  onSome(['I-study-week-forward'], async (data: XyzwSession) => {
    const state = data.gameData.value.studyStatuses?.[data.tokenId];
    if (!state || state.cancelled || state.status !== 'answering') return;
    state.status = 'claiming_rewards';
    try {
      for (let rewardId = 1; rewardId <= 10 && !state.cancelled; rewardId++) {
        try {
          if (!data.client) throw new Error('答题领奖连接不可用');
          await data.client.sendWithPromise('study_claimreward', { rewardId }, 5000);
          state.claimed++;
        } catch (error) {
          const result = taskErrorResult(error);
          (result.status === 'warning' ? state.warnings : state.errors).push(`奖励 ${rewardId}：${result.detail}`);
        }
        await sleep(200);
      }
      const finalStatus = state.cancelled ? 'stopped' : state.errors.length ? (state.claimed ? 'partial' : 'failed') : state.warnings.length ? 'warning' : 'completed';
      let after = '未查询';
      if (!state.cancelled && data.client) {
        try { after = studySnapshot(await data.client.sendWithPromise('role_getroleinfo', {}, 5000)); }
        catch (error) { after = `读回失败:${taskErrorResult(error).detail}`; }
      }
      state.detail = [`${state.cancelled ? '手动停止；' : ''}答题请求已响应 ${state.answeredCount}/${state.questionCount}（不代表全对），领奖响应 ${state.claimed}/10`,
        ...studyErrors(state.errors), ...studyErrors(state.warnings),
        `study_answer→study_claimreward；学习前[${state.before}]；后[${after}]；未自动重试`].join('；');
      state.status = state.cancelled ? 'stopped' : finalStatus;
      gameLogger.info(`答题结束: ${data.tokenId} ${state.status}`);
    } finally {
      state.isAnswering = false;
    }
  });
};
