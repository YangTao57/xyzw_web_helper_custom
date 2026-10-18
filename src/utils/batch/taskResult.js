export const TERMINAL_STATUSES = new Set(["completed", "skipped", "warning", "partial", "failed", "stopped", "unavailable"]);
export function recordTaskResult(ref, tokenId, status, details = [], warnings = []) {
  if (typeof ref.recordResult === "function") ref.recordResult(tokenId, status, details, warnings);
  else ref.value[tokenId] = status;
  return { tokenId, status, details: Array.isArray(details) ? details : [details], warnings };
}
export function taskErrorResult(error, progress = false) {
  if (error?.stopped) return { status: "stopped", detail: "手动停止" };
  const detail = String(error?.message || "请求失败，未提供详细原因");
  if (/超时|timeout/i.test(detail)) return { status: "warning", detail: `结果待核验：${detail}；未自动重试` };
  return { status: progress ? "partial" : "failed", detail };
}
// helperStopTime only proves helper timing, not reward availability. Never guess numeric codes.
export function isNoClaimableBottle(error, requestCmd) {
  if (requestCmd !== "bottlehelper_claim" || error?.requestCmd && error.requestCmd !== requestCmd) return false;
  const text = String(error?.message || "").replace(/^服务器错误\s*[:：]\s*\d+\s*[-－—]\s*/, "").trim();
  return /^(?:当前)?(?:没有|无)(?:可领取的?盐罐|可领取盐罐|可领取的?罐子)[。！!]?$/u.test(text);
}
