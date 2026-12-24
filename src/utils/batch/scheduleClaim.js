import { withBrowserMutex } from "./browserMutex.js";
import { removeRetiredTasks } from "./retiredActivities.js";

export function scheduleCopy(task) {
  const copy = JSON.parse(JSON.stringify(task));
  delete copy.connectedTokens;
  return removeRetiredTasks(copy);
}
export function minuteKey(now) {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes()]
    .map(n => String(n).padStart(2, "0")).join("");
}
const nextTurn = () => new Promise(resolve => setTimeout(resolve, 0));
const newOwner = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
const configKey = "scheduledTasks";
const markerKey = id => "xyzw_schedule_minute_v2:" + id;
const serialize = tasks => JSON.stringify(tasks.map(scheduleCopy));

export function createScheduleBook(env = globalThis) {
  const lock = (name, fn) => withBrowserMutex(name, fn, env);
  const read = () => {
    const raw = env.localStorage.getItem(configKey);
    const parsed = raw === null ? [] : JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.some(t => !t || t.id == null)
        || new Set(parsed.map(t => String(t.id))).size !== parsed.length)
      throw new Error("定时配置格式无效或任务 ID 重复");
    const tasks = parsed.map(scheduleCopy);
    return { raw, tasks, dirty: raw !== null && serialize(tasks) !== raw };
  };
  const save = async (tasks, expected) => {
    const prior = new Map((expected == null ? [] : JSON.parse(expected)).map(t => [t.id, scheduleCopy(t)]));
    const next = serialize(tasks.map(task => {
      const copy = scheduleCopy(task);
      const old = prior.get(copy.id);
      // 即使在排队时停用又重新启用，原排队项也不能复活。其他任务不受影响。
      if (old && JSON.stringify(copy) === JSON.stringify(old)) return copy;
      return { ...copy, scheduleVersion: newOwner() };
    }));
    const ids = tasks.map(t => String(t.id));
    if (new Set(ids).size !== ids.length || tasks.some(t => t.id == null))
      throw new Error("定时任务 ID 缺失或重复");
    const saved = await lock("schedule-config", () => {
      const storage = env.localStorage;
      if (storage.getItem(configKey) !== expected) return false;
      storage.setItem(configKey, next);
      return storage.getItem(configKey) === next;
    });
    if (!saved) return false;
    if (!env.indexedDB) await nextTurn();
    return env.localStorage.getItem(configKey) === next;
  };
  const claim = async (task, now, alive = () => true) => {
    const copy = scheduleCopy(task);
    const version = JSON.stringify(copy);
    const { id } = copy;
    const key = markerKey(id);
    const minute = minuteKey(now);
    const owner = newOwner();
    const ownsMinute = () => {
      const mark = JSON.parse(env.localStorage.getItem(key));
      return mark?.minute === minute ? mark.owner === owner : mark?.minute > minute;
    };
    const legacy = `${id}_${now.getDate()}_${now.getHours()}_${now.getMinutes()}`;
    const current = () => {
      try {
        if (!alive()) return false;
        const fresh = read().tasks.find(t => t.id === id);
        return !!fresh?.enabled && JSON.stringify(fresh) === version;
      } catch { return false; }
    };
    const update = status => lock(key, () => {
      const storage = env.localStorage;
      const old = JSON.parse(storage.getItem(key));
      // 更晚一分钟的登记可能已在排队。旧任务结束时不能覆盖它。
      if (old?.minute !== minute || old.owner !== owner) return false;
      storage.setItem(key, JSON.stringify({ minute, owner, status }));
      return true;
    });
    const ticket = await lock(key, ledger => {
      if (!current()) return null;
      const storage = env.localStorage;
      const previous = JSON.parse(storage.getItem(key));
      if (previous && !/^\d{12}$/.test(previous.minute)) throw new Error("定时执行记录格式无效");
      if (previous?.minute >= minute || ledger?.previous >= minute) return null;
      // 旧版只有日、时、分。首次升级遇到相同标记时保守跳过一次，随后只用完整日期。
      const oldKey = "lastTaskExecution_" + id;
      const migrated = !previous && storage.getItem(oldKey) === legacy;
      const entry = JSON.stringify({ minute, owner, status: migrated ? "legacy" : "queued" });
      storage.setItem(key, entry);
      if (storage.getItem(key) !== entry) {
        if (JSON.parse(storage.getItem(key))?.minute >= minute) return null;
        throw new Error("定时执行记录写入失败");
      }
      ledger?.remember(minute);
      if (migrated) return null;
      storage.setItem(oldKey, legacy);
      return { task: copy, executionKey: `${id}_${minute}`, update, current: () => {
        try { return current() && ownsMinute(); } catch { return false; }
      } };
    });
    if (!ticket) return null;
    // 只有 Web Locks 时在下一轮事件中复查唯一归属，避免两个写入者误认同一条记录。
    if (!env.indexedDB) await nextTurn();
    return ownsMinute() ? ticket : null;
  };
  return { read, save, claim };
}
