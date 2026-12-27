import { paceClubRequest } from "./clubRequestPacer.js";
// 只在打开或刷新月赛助威时请求，其他任务无需读取活动配置。
const cdn = "https://xxz-xyzw-res.hortorgames.com/data";
let cached;

export function warGuessDates(schedule) {
  const dates = new Set();
  for (const row of Object.values(schedule ?? {})) {
    const date = row?.serverDate;
    if (row?.legionWarType !== 2 || typeof date !== "string" || !/^\d{4}\/\d{2}\/\d{2}$/.test(date)) continue;
    const iso = date.replaceAll("/", "-");
    const start = Date.parse(iso + "T00:00:00Z");
    if (Number.isFinite(start) && new Date(start).toISOString().slice(0, 10) === iso) dates.add(date);
  }
  return [...dates].sort();
}

export async function loadWarGuessDates(signal, request = globalThis.fetch, pace = paceClubRequest, stopped = () => false) {
  const read = path => pace(async () => {
    const response = await request(`${cdn}/${path}`, { signal, cache: "no-cache" });
    if (!response.ok) throw new Error("赛程读取失败");
    return response.json();
  }, () => !signal?.aborted && !stopped());
  const version = (await read("version.json"))?.version;
  if (typeof version !== "string" || !/^[\w-]+$/.test(version)) throw new Error("赛程版本无效");
  if (cached?.version === version) return cached.dates;
  const config = await read(`${version}/config.json`);
  const dates = warGuessDates(config?.LegionScheduleConf);
  if (!dates.length) throw new Error("未找到有效月赛日期");
  if (!signal?.aborted) cached = { version, dates };
  return dates;
}

export function warGuessWindow(dates, now = Date.now()) {
  const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10).replaceAll("-", "/");
  const next = dates.find(date => date >= today);
  if (!next) return { open: false, tip: "暂无后续月赛赛程，可稍后刷新" };
  if (next !== today) return { open: false, tip: `下次月赛助威为 ${next} 北京时间 00:00 至 19:55 前` };
  const closesAt = Date.parse(today.replaceAll("/", "-") + "T19:55:00+08:00");
  if (now >= closesAt) return { open: false, tip: "今日月赛助威已于北京时间 19:55 截止" };
  return { open: true, closesAt, tip: "今日月赛助威将于北京时间 19:55 截止" };
}

export function canCheer(closesAt, now = Date.now()) {
  return Number.isSafeInteger(closesAt) && now >= closesAt - (19 * 60 + 55) * 60000 && now < closesAt;
}
