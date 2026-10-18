export const STATUS_LABELS = { waiting: "等待", queued: "排队", running: "执行中", completed: "完成", partial: "部分完成", skipped: "跳过", missed: "错过", failed: "失败" };
export function getDueState(plan, record, now, graceMinutes = 5) {
  if (plan.type === "reserved" || record || now < plan.scheduledAt)
    return null;
  // BATCH_RUNTIME_FIX_20261015: legacy zero/invalid values use five minutes.
  const grace = Number(graceMinutes);
  const windowMinutes = Number.isFinite(grace) && grace > 0 ? Math.min(60, Math.max(1, grace)) : 5;
  return now - plan.scheduledAt > windowMinutes * 60000 ? "missed" : "queued";
}
export function summarizeEntries(entries) {
  if (!entries.length)
    return { status: "skipped", entries };
  const statuses = entries.map((entry) => entry.status);
  const bad = statuses.filter((status) => !["completed", "warning", "skipped"].includes(status));
  const status = bad.length
    ? (bad.length < statuses.length || statuses.includes("partial") ? "partial" : "failed")
    : statuses.every((s) => s === "skipped") ? "skipped" : "completed";
  return { status, entries };
}
export function canRetry(record, records) {
  if (!record || !["failed", "partial", "skipped", "missed"].includes(record.status))
    return false;
  const root = record.parentExecutionKey || record.executionKey;
  return !records.some((item) => (item.executionKey === root || item.parentExecutionKey === root)
    && ["queued", "running"].includes(item.status));
}

