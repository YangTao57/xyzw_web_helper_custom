// BATCH_DAILY_WARNING_V1: only enabled by the batch daily entry point.
const WARNING_CODES = new Set([
  200020, 200160, 400000, 400190, 700020, 1000020,
  1400010, 2300190, 3300050, 3300060, 3500020,
]);

export function classifyBatchDailyError(error) {
  const originalMessage = String(error?.message || error || "未知错误");
  const rawCode = error?.code;
  let code = null;
  if (typeof rawCode === "number" && Number.isSafeInteger(rawCode)) {
    code = rawCode;
  } else if (typeof rawCode === "string" && /^\d+$/.test(rawCode.trim())) {
    const parsed = Number(rawCode.trim());
    if (Number.isSafeInteger(parsed)) code = parsed;
  }
  if (code === null) {
    const match = originalMessage.match(/^服务器错误\s*[:：]\s*(\d+)\s*[-－—]/);
    if (match && Number.isSafeInteger(Number(match[1]))) code = Number(match[1]);
  }
  const cmd = String(error?.requestCmd || "").toLowerCase();
  const ignored = (code === 12000116 && cmd === "collection_claimfreereward")
    || (code === 2600040 && cmd === "dungeon_selecthero");
  const level = ignored ? "ignore" : WARNING_CODES.has(code) ? "warning" : "error";
  const description = originalMessage.replace(/^服务器错误\s*[:：]\s*\d+\s*[-－—]\s*/, "");
  return {
    code,
    level,
    originalMessage,
    message: level === "warning" && code === 200020
      ? `${description}（执行结果未确认）`
      : description,
  };
}

