import { BATCH_IDS } from "./weeklyPlan.js";

export function resolveBatches(config, groups, tokens) {
  const validIds = new Set(tokens.map((token) => token.id));
  const batches = {};
  const owners = new Map();
  const duplicates = new Set();
  for (const batchId of BATCH_IDS) {
    const binding = config.batches?.[batchId];
    const group = groups.find((item) => item.id === binding?.groupId);
    const ids = binding?.enabled === false ? [] : [...new Set(group?.tokenIds || [])].filter((id) => validIds.has(id));
    batches[batchId] = { tokenIds: ids, groupName: group?.name || "未绑定", enabled: binding?.enabled !== false };
    ids.forEach((id) => {
      if (owners.has(id))
        duplicates.add(id);
      owners.set(id, batchId);
    });
  }
  return { batches, valid: duplicates.size === 0, duplicates: [...duplicates], allTokenIds: [...new Set(BATCH_IDS.flatMap((id) => batches[id].tokenIds))] };
}
export function resolvePlanTokens(plan, config, groups, tokens) {
  if (plan.scheduleId === "tokenRefresh" && plan.batchId === "TOKENS") {
    const tokenIds = [...new Set(tokens.map(t => t.id).filter(id => id != null))];
    return { status: tokenIds.length ? "ready" : "skipped", reason: tokenIds.length ? "" : "本地没有已导入账号", tokenIds };
  }
  const result = resolveBatches(config, groups, tokens);
  if (!result.valid)
    return { status: "skipped", reason: "自动计划批次存在重复账号", tokenIds: [] };
  const tokenIds = plan.batchId === "ALL" ? result.allTokenIds : result.batches[plan.batchId]?.tokenIds || [];
  return { status: tokenIds.length ? "ready" : "skipped", reason: tokenIds.length ? "" : "当前批次为空或已禁用", tokenIds };
}
