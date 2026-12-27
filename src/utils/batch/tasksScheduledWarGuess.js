import { openClubSession } from "./clubRequestPacer.js";
// 自建定时专用。只在执行时读官方月赛赛程，每个账号独立读榜，不访问手动弹窗。
import { canCheer, loadWarGuessDates, warGuessWindow } from "./warGuessSchedule.js";
import { warGuessChannel, runWarGuessRewards } from "./warGuessRewards.js";
import { withBrowserMutex } from "./browserMutex.js";
import { recordTaskResult } from "./taskResult.js";

const result = (status, detail) => ({ status, detail });
const number = value => {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

// 必须先汇总所有队伍的个人次数。热度同分时优先官方名次，其次使用较小的俱乐部 ID。
export function hottestWarGuess(list) {
  const rows = list && typeof list === "object" ? Object.values(list) : [];
  if (!rows.length) return null;
  let total = 0;
  const ids = new Set();
  const choices = [];
  for (const row of rows) {
    const id = number(row?.id);
    const used = row?.guessNum === undefined ? 0 : number(row.guessNum);
    if (!id || ids.has(id) || used === null || used > 20) return null;
    ids.add(id);
    total += used;
    choices.push({ id, used, heat: number(row.totalNum), rank: number(row.rank) || Number.MAX_SAFE_INTEGER,
      name: typeof row.name === "string" ? row.name.replace(/[\r\n\t]/g, " ").trim().slice(0, 32) : "" });
  }
  if (total > 20) return null;
  if (total === 20) return { total, target: null };
  if (choices.some(row => row.heat === null)) return null;
  choices.sort((a, b) => b.heat - a.heat || a.rank - b.rank || a.id - b.id);
  return { total, target: choices[0] };
}

// 网络请求在互斥区外执行。确认未发出才撤销；超时、断线或重复的旧榜单不能触发第二次助威。
async function markCheer(d, key, value) {
  return withBrowserMutex(key, tx => {
    const prior = tx?.previous ?? d.storage.getItem(key);
    if (value === "pending" && prior != null) return false;
    if (value === null) d.storage.removeItem(key);
    else d.storage.setItem(key, value);
    if (d.storage.getItem(key) !== value) throw new Error("记录不可用");
    tx?.remember(value);
    return true;
  }, d.env);
}

async function scheduleWindow(d, now, stopped) {
  const controller = new AbortController();
  // 版本和配置两次读取最多另需两个 3 秒的主动间隔。
  const timer = setTimeout(() => controller.abort(), 16000);
  try {
    const dates = await loadWarGuessDates(controller.signal, d.warGuessFetch, d.clubPace, stopped);
    if (controller.signal.aborted) throw new Error("赛程超时");
    return warGuessWindow(dates, now());
  } finally { clearTimeout(timer); }
}

async function runAccount(d, token, ctx) {
  const { tokenStore: store } = d;
  const { id } = token;
  const { stopped, open, closesAt, seen, now } = ctx;
  const interrupted = () => stopped() ? result("stopped", "已停止") : result("skipped", "月赛助威已截止");
  let owned, stage = "连接账号", attempted = false, key, selected = "";
  try {
    if (!open()) return interrupted();
    const status = store.getWebSocketStatus(id);
    if (status !== "connected") {
      if (!["disconnected", "error"].includes(status)) return result("failed", "账号连接正忙，未助威");
      await openClubSession(d, token, () => !open(), d.openReadOnly);
      owned = store.getWebSocketClient(id);
      if (!owned) return result("failed", "未取得月赛连接");
    }
    if (!open()) return interrupted();
    const { send, current } = warGuessChannel(d, token, stopped);
    stage = "核对角色";
    const roleId = (await send("role_getroleinfo", {}, 8000, open))?.role?.roleId;
    if (!Number.isSafeInteger(roleId) || roleId <= 0 ||
        (Number(token.roleId) > 0 && String(roleId) !== String(token.roleId)))
      return result("failed", "角色身份不匹配，未助威");
    if (seen.has(roleId)) return result("skipped", "同一角色本批已处理");
    seen.add(roleId);
    if (!open()) return interrupted();
    // 领取失败仍可使用已有拍手器。榜单必须来自当前连接。
    try { await send("warguess_getguesscoinreward", {}, 3000, open); }
    catch (error) {
      if (error?.code === 400340) return result("warning", "领取拍手器待核验（400340，warguess_getguesscoinreward），未继续");
    }
    if (!open()) return interrupted();
    stage = "读取热度榜";
    const data = await send("warguess_getrank", { bfId: "" }, 5000, open);
    if (!open()) return interrupted();
    const ranking = hottestWarGuess(data?.list);
    if (!ranking) return result("warning", "热度榜或助威次数无法确认，未助威、未兑换");
    const { total, target } = ranking;
    if (target) {
      const use = 20 - total;
      selected = (target.name || "俱乐部") + "（ID " + target.id + "，热度 " + target.heat + "）";
      key = "xyzw_war_guess_auto_v1:" + closesAt + ":" + roleId;
      stage = "登记助威";
      if (!await markCheer(d, key, "pending"))
        return result("warning", "本场有助威记录但榜单未满 20 次，未重复提交，请核验");
      if (!open() || !current()) {
        await markCheer(d, key, null);
        return open() ? result("failed", "连接已更换，未助威") : interrupted();
      }
      stage = "提交助威";
      attempted = true;
      const reply = (await send("warguess_startguess", { guessCoin: use, legionId: target.id }, 5000, open))?.guessLegion;
      if (!reply || (reply.id && String(reply.id) !== String(target.id)) ||
          number(reply.guessNum) !== target.used + use)
        return result("warning", selected + " 助威回执待核验，未重试或兑换");
      await markCheer(d, key, "verified");
      selected += "，本次助威 " + use + " 次，累计 20/20";
    } else {
      selected = "助威已满 20 次，仅检查邮件及兑换";
    }
    if (stopped()) return result("stopped", selected + "，已停止");
    stage = "领取邮件与兑换";
    const outcome = await runWarGuessRewards({ send, stopped, expectedRole: roleId, afterCheer: attempted,
      now, storage: d.storage, env: d.env, sleep: d.sleep });
    return result(outcome.status === "skipped" && attempted ? "completed" : outcome.status,
      selected + "，" + outcome.detail);
  } catch (error) {
    const code = Number.isSafeInteger(error?.code) ? "（" + error.code + "）" : "";
    if (attempted && error?.warGuessNotSent) {
      try { await markCheer(d, key, null); } catch { return result("warning", "未发出，防重记录待核验"); }
    } else if (attempted) {
      return result("warning", selected + " " + stage + "待核验" + code + "，未重试");
    }
    return !open() ? interrupted() : result("failed", stage + "失败" + code + "，未继续");
  } finally {
    if (owned) {
      try {
        if (store.getWebSocketClient(id) === owned) await d.closeReadOnly(id);
        else d.releaseConnectionSlot(id);
      } catch { d.addLog({ time: new Date().toLocaleTimeString(), type: "warning", message: "[月赛助威] 临时连接清理失败" }); }
    }
  }
}

export async function batchWarGuessAuto(d, ids) {
  const targets = [...new Set(ids)].map(id => {
    const t = d.tokens.value.find(row => row.id === id);
    return t ? { id, name: t.name, roleId: t.roleId, token: t.token } : { id, missing: true };
  });
  if (!targets.length) return [];
  const now = d.now || Date.now;
  const stopped = () => d.shouldStop.value || !!d.disposed?.();
  const report = (token, row) => {
    const { status, detail } = row;
    const logged = recordTaskResult(d.tokenStatus, token.id, status, [detail], [], { verificationRequired: status === "warning" });
    if (["completed", "skipped"].includes(status)) logged.observations = [detail];
    d.addLog({ type: status === "failed" ? "error" : status === "warning" ? "warning" : "info",
      time: new Date().toLocaleTimeString(), message: "[月赛助威][" + (token.name || "未命名账号") + "] " + detail });
    return logged;
  };
  const all = (status, text) => targets.map(t => report(t, result(status, text)));
  if (stopped()) return all("stopped", "已停止");
  d.isRunning.value = true;
  try {
    let schedule;
    try { schedule = await scheduleWindow(d, now, stopped); }
    catch {
      return stopped() ? all("stopped", "已停止") : all("warning", "无法核验官方月赛赛程，未助威、未兑换");
    }
    if (stopped()) return all("stopped", "已停止");
    if (!schedule.open) return all("skipped", schedule.tip);
    const { closesAt } = schedule;
    const ctx = { closesAt, now, stopped, seen: new Set(), open: () => !stopped() && canCheer(closesAt, now()) };
    const results = new Array(targets.length);
    for (const [i, t] of targets.entries()) {
      const live = d.tokens.value.find(item => item.id === t.id);
      if (t.missing || !live || live.token !== t.token) {
        results[i] = report(t, result("unavailable", "账号不存在或已改变"));
        continue;
      }
      d.tokenStatus.value[t.id] = "running";
      results[i] = report(t, await runAccount(d, t, ctx));
    }
    return results;
  } finally { d.isRunning.value = false; }
}
