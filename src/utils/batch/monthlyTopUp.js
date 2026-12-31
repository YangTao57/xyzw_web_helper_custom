import { gameTimestamp, getGameNow } from "../autoSchedule/activityCycle.js";
import { ARENA_TARGET, FISH_TARGET } from "./constants.js";
import { needsCooldown, paceMonthlyTopUp, topUpErrorCode } from "./monthlyTopUpPacer.js";
import { recordTaskResult } from "./taskResult.js";

const actions = new Set(["artifact_lottery", "artifact_exchange", "presetteam_saveteam", "arena_startarea"]);
const result = (status, detail) => ({ status, detail });
const complete = () => result("completed", "已达标");
const body = data => data?.body ?? data?.data ?? data;

export function isArenaOpenAt(ms = Date.now()) {
  const { hour } = getGameNow(ms);
  return hour >= 6 && hour < 22;
}

function targetFor(dateKey, total) {
  const [year, month, day] = dateKey.split("-").map(Number);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Math.ceil(total * day / days);
}

function stop(detail, status = "warning") {
  throw Object.assign(new Error(detail), { topUpResult: result(status, detail) });
}

function count(raw, label) {
  if ((typeof raw !== "number" && !/^\d+$/.test(String(raw ?? ""))) ||
      !Number.isSafeInteger(Number(raw)) || Number(raw) < 0) stop(label + "异常，已停止");
  return Number(raw);
}

async function fish(ctx) {
  const { send, readRole, progress, target, dateKey } = ctx;
  let role = await readRole();
  const stamp = count(role.statisticsTime?.["artifact:normal:lottery:time"] ?? 0, "免费钓鱼时间");
  const last = stamp < 1e12 ? stamp * 1000 : stamp;
  const draw = (lotteryNumber, timeout) =>
    send("artifact_lottery", { lotteryNumber, newFree: true, type: 1 }, timeout);
  if (last < gameTimestamp(dateKey)) {
    const free = Math.min(3, target - ctx.num);
    for (let i = 0; i < free; i++) await draw(1, 8000);
    await progress(free);
    if (ctx.num >= target) return complete();
    role = await readRole();
  }

  // 只在现有鱼竿和本次缺口内分批使用，最多每 50 竿复核一次。
  const rods = r => count(r.items?.[1011]?.quantity ?? 0, "鱼竿数量");
  let budget = Math.min(rods(role), target - ctx.num);
  while (budget > 0) {
    const group = Math.min(budget, 50);
    for (let left = group; left > 0; left -= 10) await draw(Math.min(10, left), 12000);
    await progress(group);
    budget = Math.min(budget - group, target - ctx.num);
    if (budget > 0) budget = Math.min(budget, rods(await readRole()));
  }
  const latest = await readRole();
  const rewards = Math.floor(count(latest.statistics?.["artifact:point"] ?? 0, "钓鱼积分") / 20);
  for (let i = 0; i < rewards; i++) await send("artifact_exchange", {}, 3000);
  if (rewards) ctx.notes.push("已领取累计奖励 " + rewards + " 次");
  return ctx.num >= target ? complete() : result("partial", "鱼竿不足，未达标");
}

async function teamId(send) {
  const response = await send("presetteam_getinfo");
  return count(body(response)?.presetTeamInfo?.useTeamId, "当前阵容");
}

async function arena(ctx, d, id) {
  const { send, readRole, progress, target } = ctx;
  const tickets = async () => count((await readRole()).items?.[1007]?.quantity ?? 0, "咸神门票");
  let left = await tickets();
  if (!left) return result("skipped", "无咸神门票，未开战");

  // 保留原建连逻辑的战斗版本读取。使用本号回包，避免复用上一账号的版本。
  const info = body(await send("fight_startlevel"));
  const battleVersion = count(info?.battleData?.version ?? info?.battleData?.battleVersion
    ?? info?.battleData?.result?.battleVersion ?? info?.battleVersion ?? info?.version, "战斗版本");
  if (!battleVersion) stop("未确认战斗版本，未开战");
  const config = d.loadSettings?.(id) || d.currentSettings;
  const selected = count(config?.arenaFormation, "竞技场阵容");
  const original = await teamId(send);
  if (selected !== original) {
    await send("presetteam_saveteam", { teamId: selected });
    // 仅在同一个连接仍使用本任务切入的阵容时回切，不覆盖外部改阵。
    ctx.restore = async cleanup => {
      const current = await teamId(cleanup);
      if (current === original) return;
      if (current !== selected) stop("阵容已变化，未覆盖");
      await cleanup("presetteam_saveteam", { teamId: original });
    };
  }
  await send("arena_startarea", {}, 6000);
  let fights = 0;
  while (left > 0 && fights < 100 && ctx.num < target) {
    const plan = Math.min(Math.ceil(Math.min(target - ctx.num, left) / 2), 100 - fights);
    for (let i = 0; i < plan; i++) {
      const targets = await send("arena_getareatarget", {}, 8000);
      const targetId = d.pickArenaTargetId(body(targets));
      if (!targetId) stop("未找到可用的竞技场对手，停止该账号");
      await send("fight_startareaarena", { targetId, battleVersion }, 15000);
      fights++;
    }
    // 战斗可能增加不同分值。先核实有进展，再决定下一轮，禁止空转。
    await progress(1);
    if (ctx.num >= target) return complete();
    if (fights < 100) left = Math.min(left - plan, await tickets());
  }
  return result("partial", fights >= 100 ? "已达单次 100 场上限" : "咸神门票不足，未达标");
}

function failed(error, stage) {
  if (error?.topUpResult) return error.topUpResult;
  const code = topUpErrorCode(error);
  const slow = needsCooldown(error);
  const reason = code === "400340" ? "服务器返回未知错误" :
    slow ? "操作过快" : /超时|timeout/i.test(String(error?.message)) ? "请求超时" : "请求失败";
  return result("warning", stage + " " + reason + (code ? "（" + code + "）" : "")
    + "，结果待核验，未重试" + (slow ? "，后续请求冷却 5–8 秒" : ""));
}

async function runOne(d, account, kind, dateKey, now, log) {
  const { id } = account;
  const store = d.tokenStore;
  const pace = d.topUpPace ?? paceMonthlyTopUp;
  const isArena = kind === "arena";
  const target = targetFor(dateKey, isArena ? ARENA_TARGET : FISH_TARGET);
  const ctx = { dateKey, target, notes: [] };
  let client, socket, owned = false, row, stage = "建连";
  let expected = Number(account.roleId) > 0 ? String(account.roleId) : null;
  const stopped = () => d.shouldStop.value || d.topUpDisposed?.();
  const valid = () => d.tokens.value.some(t => t.id === id && t.token === account.token
    && t.roleId === account.roleId && t.wsUrl === account.wsUrl);
  const checkSession = () => {
    if (!valid() || !client || store.getWebSocketStatus(id) !== "connected" ||
        store.getWebSocketClient(id) !== client || client.socket !== socket) {
      stop("账号或连接发生变化，已停止，结果待核验");
    }
  };
  const checkWindow = () => {
    if (stopped()) stop("已停止", "stopped");
    const ms = now();
    const status = ctx.num == null ? "skipped" : "partial";
    if (dateKey !== getGameNow(ms).dateKey) stop("已跨北京时间日期，结束本次补齐", status);
    if (isArena && !isArenaOpenAt(ms)) stop("不在竞技场开放时间（北京时间 06:00 至 22:00）", status);
    if (!valid()) stop("账号已移除或更换", "unavailable");
  };

  // 每条命令等待后再检查停止、时段、账号和连接。清理只允许核实与恢复原阵容。
  const channel = cleanup => async (cmd, params = {}, timeout = 5000) => {
    const mode = cmd === "fight_startareaarena" ? "fight" : actions.has(cmd) ? "action" : "read";
    const delays = d.delayConfig || {};
    const floor = mode === "fight" ? delays.refresh : mode === "read" ? delays.command :
      Math.max(delays.action || 0, delays.battle || 0);
    const check = () => {
      if (!cleanup) checkWindow();
      checkSession();
    };
    stage = cmd;
    const reply = await pace(() => store.sendMessageWithPromise(id, cmd, params, timeout), check, mode, floor);
    checkSession();
    if (reply == null) stop(cmd + " 未收到响应，待核验，未重试");
    return reply;
  };
  ctx.send = channel(false);
  ctx.progress = async (minimum = 0) => {
    const reply = await ctx.send("activity_get", {}, 10000);
    const activity = reply.activity ?? body(reply)?.activity ?? body(reply);
    const record = isArena ? activity?.myArenaInfo : activity?.myMonthInfo?.["2"];
    const num = count(record?.num, "月度进度");
    if (getGameNow(now()).dateKey !== dateKey) stop("复核时已跨日，结果待核验");
    const previous = ctx.num;
    ctx.num = num;
    if (minimum && num - previous < minimum && num < target) stop("进度增长未确认，停止后续消耗，未重试");
    if (num < target) log("进度 " + num + "/" + target + "，还差 " + (target - num));
  };
  ctx.readRole = async () => {
    const reply = await ctx.send("role_getroleinfo", {}, 10000);
    const role = reply.role ?? body(reply)?.role;
    if (!role || !Number(role.roleId) || (expected && expected !== String(role.roleId))) {
      stop("未确认本账号角色，已停止");
    }
    expected = String(role.roleId);
    return role;
  };

  try {
    checkWindow();
    d.tokenStatus.value[id] = "running";
    if (store.getWebSocketStatus(id) !== "connected") {
      const checkOpen = () => {
        checkWindow();
        if (!["disconnected", "error"].includes(store.getWebSocketStatus(id))) stop("连接正忙，未新建连接");
      };
      // 新连接会自动查询一次角色，所以建连也参与同一队列的间隔。
      await pace(() => d.openTopUpConnection(id, () => {
        try { checkWindow(); return false; } catch { return true; }
      }), checkOpen, "read", d.delayConfig?.command);
      owned = true;
    }
    client = store.getWebSocketClient(id);
    socket = client?.socket;
    checkSession();
    await ctx.progress();
    row = ctx.num >= target ? complete() : isArena ? await arena(ctx, d, id) : await fish(ctx);
  } catch (error) {
    row = failed(error, stage);
    if (stage === "建连" && stopped()) row = result("stopped", "已停止");
  } finally {
    if (ctx.restore) {
      try { await ctx.restore(channel(true)); }
      catch (error) {
        ctx.notes.push("原阵容恢复待核验，" + failed(error, stage).detail);
        row.status = "warning";
      }
    }
    if (owned) {
      try {
        if (client && store.getWebSocketClient(id) === client && client.socket === socket) await d.closeTopUpConnection(id);
        else d.releaseConnectionSlot(id);
      } catch {
        ctx.notes.push("临时连接清理失败");
        row.status = "warning";
      }
    }
  }
  if (ctx.num != null) ctx.notes.unshift("最近核实进度 " + ctx.num + "/" + target);
  return result(row.status, [...ctx.notes, row.detail].join("，"));
}

export async function runMonthlyTopUp(d, kind) {
  const ids = [...new Set(d.selectedTokens.value)];
  if (!ids.length || d.isRunning.value) return [];
  const accounts = ids.map(id => {
    const t = d.tokens.value.find(item => item.id === id);
    return { id, name: t?.name, token: t?.token, roleId: t?.roleId, wsUrl: t?.wsUrl };
  });
  const now = d.topUpNow ?? Date.now;
  const dateKey = getGameNow(now()).dateKey;
  const label = kind === "arena" ? "竞技场补齐" : "钓鱼补齐";
  const rows = [];
  d.isRunning.value = true;
  try {
    d.shouldStop.value = false;
    for (const id of ids) d.tokenStatus.value[id] = "waiting";
    for (const account of accounts) {
      d.currentRunningTokenId.value = account.id;
      const log = (text, type = "info") => d.addLog({
        time: new Date().toLocaleTimeString(), type,
        message: "[" + label + "][" + (account.name || "未命名账号") + "] " + text,
      });
      const { status, detail } = await runOne(d, account, kind, dateKey, now, log);
      rows.push(recordTaskResult(d.tokenStatus, account.id, status, [detail], [], {
        verificationRequired: status === "warning",
      }));
      log(detail, status === "completed" ? "success" : status === "skipped" ? "info" : "warning");
    }
    const done = rows.filter(row => row.status === "completed").length;
    const summary = label + "结束，达标 " + done + "/" + rows.length;
    if (done === rows.length) d.message.success(summary);
    else d.message.warning(summary + "，请查看日志");
    return rows;
  } finally {
    d.currentRunningTokenId.value = null;
    d.isRunning.value = false;
  }
}
