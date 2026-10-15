import { BATCH_IDS } from "./weeklyPlan.js";

export const CONFIG_KEY = "auto-weekly-schedule:v1";
export const RECORD_PREFIX = "auto-weekly-execution:v1:";
export function normalizeConfig(value = {}) {
  const config = value && typeof value === "object" ? value : {};
  const grace = Number(config.graceMinutes ?? 5);
  return { enabled: config.enabled === true, timezone: "Asia/Shanghai", scheduleVersion: 1, manualCycleOverride: ["blackMarket", "recruit", "box"].includes(config.manualCycleOverride) ? config.manualCycleOverride : "auto", graceMinutes: Number.isFinite(grace) && grace > 0 ? Math.min(60, Math.max(1, grace)) : 5, batches: Object.fromEntries(BATCH_IDS.map((id) => [id, {
    groupId: typeof config.batches?.[id]?.groupId === "string" ? config.batches[id].groupId : null,
    enabled: config.batches?.[id]?.enabled !== false,
  }])) };
}
export function createScheduleStorage(storage) {
  // Invalid or unavailable persistence must prevent scheduling, never erase dedupe history.
  const read = (key) => {
    const raw = storage.getItem(key);
    return raw == null ? null : JSON.parse(raw);
  };
  return {
    loadConfig: () => normalizeConfig(read(CONFIG_KEY)),
    saveConfig: (value) => {
      const config = normalizeConfig(value);
      storage.setItem(CONFIG_KEY, JSON.stringify(config));
      return config;
    },
    get: (key) => read(RECORD_PREFIX + key),
    put: (key, value) => {
      storage.setItem(RECORD_PREFIX + key, JSON.stringify({ ...value, executionKey: key }));
    },
    compactHistory: (dateKey) => {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith(RECORD_PREFIX))
          continue;
        const record = read(key);
        if (record?.dateKey < dateKey && record.entries && !["queued", "running"].includes(record.status)) {
          const { entries, ...summary } = record;
          storage.setItem(key, JSON.stringify({ ...summary, detailCount: entries.length }));
        }
      }
    },
    list: () => {
      const results = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(RECORD_PREFIX))
          results.push(read(key));
      }
      return results.filter(Boolean);
    },
  };
}

