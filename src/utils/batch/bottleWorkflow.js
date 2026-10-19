import { isNoClaimableBottle } from "./taskResult.js";

// Scope: one click / one scheduled chain, never persisted across runs or accounts.
export const createBottleTaskContext = ({ dailyGoal = false } = {}) => ({ dailyGoal, actions: new Map() });
const isObject = value => value && typeof value === "object" && !Array.isArray(value);
const roleOf = response => (response?._rawData ?? response?.data ?? response)?.role;
const numeric = value => (typeof value === "number" || typeof value === "string" && value.trim() !== "") && Number.isFinite(Number(value)) ? Number(value) : null;
export const bottleStateSummary = response => {
  const role = roleOf(response), helper = role?.bottleHelpers;
  const task = numeric(role?.dailyTask?.complete?.[14]);
  const stop = numeric(helper?.helperStopTime);
  // Only whitelisted non-credential fields; helper timer is NOT reward maturity.
  return `日常14=${task ?? "缺失"}，助手截止时间=${stop ?? "缺失"}，助手字段=${isObject(helper) ? Object.keys(helper).filter(k => /^[a-zA-Z0-9_]{1,32}$/.test(k)).sort().slice(0, 12).join("/") || "空" : "缺失"}`;
};
export const inspectBottleState = (response, dailyGoal = false) => {
  const role = roleOf(response);
  if (!isObject(role)) return { status: "warning", detail: "盐罐结果待核验：未返回角色状态，未发送领取" };
  if (dailyGoal && numeric(role.dailyTask?.complete?.[14]) === -1) {
    return { status: "skipped", detail: "今日盐罐日常任务已完成，本次日常链不再重复领取" };
  }
  if (!isObject(role.bottleHelpers)) return { status: "warning", detail: "盐罐结果待核验：缺少助手状态，未发送领取" };
  // Existing protocol has no verified reward-ready flag. Permit one explicit claim,
  // never infer availability from helperStopTime or invent a numeric error meaning.
  return { status: "request", detail: "已读取助手状态，本轮最多领取一次" };
};
const stoppedError = () => Object.assign(new Error("用户已停止，未发送后续盐罐请求"), { stopped: true });
const errorCode = error => Number(error?.code) || Number(String(error?.message || "").match(/^服务器错误\s*[:：]\s*(\d+)/)?.[1]);

export async function runBottleAction({ context, tokenId, kind, send, connect = async () => {}, stopped = () => false, delay = ms => new Promise(r => setTimeout(r, ms)) }) {
  if (stopped()) throw stoppedError();
  const key = JSON.stringify([String(tokenId), kind]);
  const prior = context.actions.get(key);
  if (prior) {
    const outcome = await prior;
    if (stopped()) throw stoppedError();
    return { status: "skipped", detail: `本轮${kind === "claim" ? "盐罐领取" : "盐罐重置"}已由前序入口处理（${outcome.error ? "失败或未确认" : outcome.result.status}），未重复发送`, reused: true };
  }
  const check = () => { if (stopped()) throw stoppedError(); };
  const request = async (cmd, params = {}) => { check(); return send(cmd, params, 5000); };
  // Install the promise before invoking any asynchronous operation.
  const pending = Promise.resolve().then(async () => {
    check(); await connect(); check();
    if (kind === "reset") {
      await request("bottlehelper_stop");
      await delay(500);
      try { await request("bottlehelper_start"); }
      catch (error) {
        if (error && typeof error === "object" && !error.stopped) error.message = `盐罐停止计时已确认，重新开始未完成：${error.message || "未知原因"}`;
        throw error;
      }
      return { status: "completed", detail: "盐罐计时重置已确认（本轮仅执行一次）" };
    }
    if (kind !== "claim") throw new Error("不支持的盐罐操作");
    const before = await request("role_getroleinfo");
    const preflight = inspectBottleState(before, context.dailyGoal);
    if (preflight.status !== "request") return { ...preflight, detail: `${preflight.detail}；${bottleStateSummary(before)}` };
    try {
      await request("bottlehelper_claim");
      return { status: "completed", detail: "盐罐领取请求已确认成功（本轮仅请求一次）" };
    } catch (error) {
      if (error?.stopped || error?.haltDaily) throw error;
      if (isNoClaimableBottle(error, "bottlehelper_claim")) return { status: "skipped", detail: "服务端明确提示无可领取盐罐" };
      if (errorCode(error) !== 2000150 || error?.requestCmd && error.requestCmd !== "bottlehelper_claim") throw error;
      let after, readFailure = "";
      try { after = await request("role_getroleinfo"); }
      catch (readError) {
        if (readError?.stopped || readError?.haltDaily) throw readError;
        readFailure = `；读回失败：${readError?.message || "无详细原因"}`;
      }
      if (context.dailyGoal && inspectBottleState(after, true).status === "skipped") {
        return { status: "skipped", detail: "盐罐领取返回2000150，但读回确认今日日常目标已完成；未重复领取" };
      }
      return { status: "warning", detail: `盐罐领取结果待核验：服务器错误2000150，可领取条件未确认，未自动重试；领取前[${bottleStateSummary(before)}]；领取后[${bottleStateSummary(after)}]${readFailure}` };
    }
  }).then(result => ({ result }), error => ({ error }));
  context.actions.set(key, pending);
  const outcome = await pending;
  if (outcome.error) throw outcome.error;
  return outcome.result;
}
