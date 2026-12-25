// SKIN_BINGO_20261225. Only this instance uses Bingo. Existing tower events keep their own runner.
import { safeError } from "../campReadOnly.js";
import { campMainlineTeam } from "./tasksCampChallenge.js";
import { recordTaskResult } from "./taskResult.js";
import { withBrowserMutex } from "./browserMutex.js";

export const SKIN_ACT = 2612251;
const BINGO = 2612252;
const TICKET = 5302;
const START = Date.parse("2026-12-25T00:00:00+08:00");
const BOSSES = [1, 2, 3, 4, 5, 6];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const dict = x => !!x && typeof x === "object" && !Array.isArray(x);
const num = x => typeof x === "string" && /^\d+$/.test(x) ? Number(x) : x;
const natural = x => Number.isSafeInteger(num(x)) && num(x) >= 0;
const nonempty = x => x != null && Object.keys(x).length > 0;
const yes = x => x === true || x === 1;
const at = (map, boss, floor) => yes(map?.[boss * 1000 + floor]);
function check(ok, reason) {
  if (!ok) throw new Error(reason);
}
export function skinEventDay(time = Date.now()) {
  const day = Math.floor((time - START) / 86400000) + 1;
  return day >= 1 && day <= 7 ? day : 0;
}

function towerSnapshot(body, season) {
  const info = body?.towerData?.actId != null ? body.towerData : body;
  check(num(info?.actId) === SKIN_ACT && dict(info.towerData), "本期活动或 Boss 列表未确认");
  // The two recordings have season 44 and 29 for the very same actId.
  check(season == null || num(info.season) === season, "本次执行中赛季发生变化");
  check(natural(info.todayUseTickCnt ?? 0) && dict(info.levelRewardMap ?? {}), "挑战次数或奖励表异常");
  return {
    bosses: info.towerData, map: info.levelRewardMap ?? {}, used: num(info.todayUseTickCnt ?? 0),
    season: num(info.season),
  };
}

function bossState(raw, boss) {
  check(dict(raw) && num(raw.towerType) === boss
    && natural(raw.actTowerLv) && num(raw.actTowerLv) >= 1 && num(raw.actTowerLv) <= 8
    && ["winCnt", "maxWinCnt", "towerScore"].every(k => natural(raw[k] ?? 0))
    && ["pass", "fighting"].every(k => [undefined, false, true, 0, 1].includes(raw[k]))
    && ["curHeroStateData", "curMonsterStateData"].every(k => raw[k] == null || dict(raw[k])),
  "Boss " + boss + " 状态不完整");
  return { ...raw, level: num(raw.actTowerLv), fighting: yes(raw.fighting), pass: yes(raw.pass) };
}

function touched(role, state, boss, t, map) {
  const custom = role.custom ?? {};
  const keys = ["act:multiTower:" + boss + ":" + SKIN_ACT, "act:multiTower:successCount:" + boss + ":" + SKIN_ACT];
  // monsterMaxHp is populated even on a pristine boss. A loss on floor 1 may leave winCnt at 0.
  return state.tried.includes(boss) || t.fighting || t.pass || t.level > 1
    || ["towerScore", "winCnt", "maxWinCnt"].some(k => num(t[k] ?? 0) > 0)
    || nonempty(t.curMonsterStateData) || nonempty(t.curHeroStateData)
    || keys.some(k => Object.hasOwn(custom, k) && ![null, 0, "0", false, ""].includes(custom[k]))
    || Object.keys(map).some(k => Math.floor(Number(k) / 1000) === boss);
}

function quantity(role) {
  check(dict(role.items), "完整角色查询缺少背包");
  if (!Object.hasOwn(role.items, TICKET)) return 0;
  const item = role.items[TICKET];
  check(dict(item) && [0, TICKET].includes(num(item.itemId ?? 0)) && natural(item.quantity),
    "抽奖道具 5302 的库存不明确");
  return num(item.quantity);
}

// SKIN_SLOT1_20261225. Preset #1 is only a source. Team type 6 is the activity's private team.
const ACTIVITY_TEAM = 6;
const positions = [0, 1, 2, 3, 4];
const sameSlots = (a, b) => positions.every(i => a[i] === b[i]);
const sameTeam = (a, b) => !!a && !!b && sameSlots(a.battleTeam, b.battleTeam)
  && a.lordWeaponId === b.lordWeaponId && a.petUId === b.petUId;

function readFormation(raw, weapon, pet) {
  check(dict(raw) || Array.isArray(raw), "队伍站位格式错误");
  // The map key is the actual position. In the one-hero capture key 2 has battleTeamSlot 4.
  const slots = {};
  for (const [slot, value] of Object.entries(raw)) {
    check(/^[0-4]$/.test(slot), "队伍站位超出范围");
    if (value == null || value === 0 || value === "0") continue;
    const id = num(dict(value) ? value.heroId ?? value.id : value);
    check(natural(id), "武将编号无效");
    if (id) slots[slot] = id;
  }
  if (!Object.keys(slots).length) return null;
  check(natural(weapon ?? 0) && (pet == null || typeof pet === "string" || natural(pet)), "队伍武器或宠物字段异常");
  return campMainlineTeam({ role: { battleTeam: slots, lordWeaponId: weapon ?? 0, petUId: pet ?? "" } });
}

function selectSlotOne(body, role, roleId) {
  const root = body?.presetTeamInfo;
  check(dict(root), "阵容槽查询回包不完整");
  check(root.roleId == null || num(root.roleId) === roleId, "阵容槽角色与当前账号不符");
  const table = root.presetTeamInfo ?? root.teams ?? root;
  check(dict(table) || Array.isArray(table), "阵容槽列表格式异常");
  // Never pick the active slot, the first nonempty entry, or a hero from bagHeroInfo.
  const slot = table[1];
  if (slot != null) {
    check(dict(slot), "阵容槽1数据异常");
    if (slot.teamInfo != null) {
      check(slot.weapon == null || dict(slot.weapon), "阵容槽1武器格式异常");
      const team = readFormation(slot.teamInfo, slot.weapon?.weaponId ?? slot.lordWeaponId ?? slot.weaponId, slot.petUId);
      if (team) return { team, source: "阵容槽1" };
    }
  }
  return { team: campMainlineTeam({ role }), source: "阵容槽1为空，使用当前主线" };
}

function compareTeam(expected, team) {
  const actual = readFormation(team, 0, "");
  check(actual && sameSlots(expected.battleTeam, actual.battleTeam), "战斗武将或站位与已确认的活动队伍不符");
}

function verifyTeamReceipt(reply, roleId, wanted) {
  const rt = reply?.roleTeam;
  check(dict(rt) && num(rt.roleId) === roleId, "活动队伍保存回执角色不匹配");
  const saved = rt.battleTeamInfo?.[ACTIVITY_TEAM];
  const weapon = rt.weapon?.[ACTIVITY_TEAM]?.weaponId;
  const pet = rt.pet?.[ACTIVITY_TEAM]?.petUId;
  const confirmed = readFormation(saved, weapon, pet);
  check(sameTeam(wanted, confirmed), "保存回执未确认目标队伍");
}

function fightOutcome(body, boss, floor, targetTeam) {
  const next = bossState(body?.towerData, boss);
  const result = body?.battleData?.result;
  const hp = num(result?.accept?.ext?.curHP);
  const win = result?.isWin;
  const team = body?.battleData?.leftTeam?.team;
  if (team) compareTeam(targetTeam, team);
  const map = body?.levelRewardMap;
  check(dict(result) && (win === undefined || typeof win === "boolean")
    && (hp === undefined || natural(hp)) && (map === undefined || dict(map)), "战斗结果格式异常");
  // A successful request alone is never a victory. A timeout or conflicting packet is never a loss.
  const advanced = floor === 8 ? next.pass && next.level === 8 && !next.fighting
    : next.level === floor + 1 && !next.pass && next.fighting;
  if ((win === true || (win === undefined && hp === 0)) && (hp == null || hp === 0)
    && advanced && (at(map, boss, floor) || num(next.maxWinCnt) >= floor)) return { next, won: true };
  if ((win === false || (win === undefined && hp > 0)) && (hp == null || hp > 0)
    && !next.pass && !next.fighting && next.level === floor && !at(map, boss, floor)
    && num(next.maxWinCnt ?? 0) < floor && (win === false || nonempty(next.curMonsterStateData))) {
    return { next, won: false };
  }
  throw new Error("战斗胜负与层数或奖励不一致");
}

// Only store a role-scoped progress record. No connection credentials, hero lists or raw replies.
function progress(storage, roleId) {
  const key = "xyzw_skin_2612251_v1:" + roleId;
  let original = storage.getItem(key);
  const state = original == null ? {
    v: 1, tried: [], streak: {}, drawn: [], pending: null, draw: null, revision: 0,
  } : JSON.parse(original);
  const p = state?.pending, d = state?.draw;
  check(state?.v === 1 && Array.isArray(state.tried) && state.tried.every(b => BOSSES.includes(b))
    && Array.isArray(state.drawn) && state.drawn.every(b => BOSSES.includes(b))
    && natural(state.revision) && dict(state.streak)
    && (state.teamPending == null || (Number.isInteger(state.teamPending) && state.teamPending >= 1 && state.teamPending <= 7))
    && Object.entries(state.streak).every(([b, s]) => BOSSES.includes(+b) && Number.isInteger(s?.floor)
      && s.floor >= 1 && s.floor <= 8 && [0, 1, 2, 3].includes(s.count) && natural(s.used))
    && (p === null || (["towers_fight", "towers_start"].includes(p?.cmd) && BOSSES.includes(p.boss)
      && Number.isInteger(p.floor) && p.floor >= 1 && p.floor <= 8 && natural(p.used) && p.day >= 1 && p.day <= 7))
    && (d === null || (Number.isInteger(d?.before) && d.before > 0 && Number.isInteger(d.day)
      && d.day >= 1 && d.day <= 7)), "本地活动记录异常，已停止");
  return {
    state,
    save() {
      check(storage.getItem(key) === original, "另一个页面修改了活动进度");
      state.revision++;
      const raw = JSON.stringify(state);
      storage.setItem(key, raw);
      check(storage.getItem(key) === raw, "活动记录无法保存");
      original = raw;
    },
  };
}

export async function runSkinAccount({
  send, storage, expectedRole, day, now = Date.now, stopped = () => false,
  pause = wait, log = () => {}, claimRole = () => true, atomic = fn => fn(),
  battleDelay = 1500, checkConnection = () => true,
}) {
  const details = [], warnings = [];
  let roleId, state, save, info, targetTeam, draws = 0, wins = 0, losses = 0, starts = 0;
  let verify = false, hardFailure = false;
  function guard() {
    check(!stopped(), "已手动停止");
    check(day && skinEventDay(now()) === day, "已跨日或不在本期，停止本轮");
    check(checkConnection(), "连接已更换或账号已移除");
  }
  async function request(cmd, args = {}) {
    guard();
    const raw = await send(cmd, args);
    const body = raw?._rawData ?? raw?.data ?? raw;
    const wire = raw?.__dreamDiagnostic;
    check(dict(body) && !Number(raw?.code) && !Number(body.code), cmd + " 回包异常");
    const response = String(wire?.responseCmd ?? raw?.cmd ?? "").toLowerCase();
    check(!response || response === cmd || response === cmd + "resp"
      || (cmd === "team_setteam" && response === "syncteamresp"), cmd + " 回包命令不匹配");
    check(!wire || ((!wire.requestCmd || wire.requestCmd === cmd)
      && (!Number(wire.resp) || Number(wire.resp) === Number(wire.requestSeq))), cmd + " 回包序号不匹配");
    const echo = num(body.role?.roleId);
    check(!roleId || !echo || echo === roleId, "回包角色不匹配");
    return body;
  }
  async function readRole() {
    const role = (await request("role_getroleinfo")).role;
    const id = num(role?.roleId);
    check(natural(id) && id > 0 && (!expectedRole || String(expectedRole) === String(id))
      && (!roleId || id === roleId), "未取得当前账号的完整角色信息");
    roleId = id;
    return role;
  }
  const readInfo = async () => towerSnapshot(await request("towers_getinfo", { actId: SKIN_ACT }), info?.season);
  const commit = () => atomic(save);
  const remember = b => { if (!state.tried.includes(b)) state.tried.push(b); };
  function markDrawn(d) {
    if (d < 7 && !state.drawn.includes(d)) state.drawn.push(d);
    state.draw = null;
  }
  function issue(error) {
    if (!stopped()) {
      verify = true;
      warnings.push("待核验，" + safeError(error));
    }
  }
  async function reconcile() {
    const p = state.pending;
    if (!p) return;
    const t = bossState(info.bosses[p.boss], p.boss);
    if (p.day < day || day === 7) {
      issue("上次挑战未确认，跳过已尝试的 Boss " + p.boss);
    } else if (p.cmd === "towers_start" && t.fighting && t.level === p.floor && info.used === p.used + 1) {
      details.push("已核实上次开战");
    } else if (p.cmd === "towers_fight" && (t.pass || t.level > p.floor) && at(info.map, p.boss, p.floor)) {
      state.streak[p.boss] = { count: 0, floor: t.level, used: info.used };
      details.push("已核实上次过层");
    } else {
      throw new Error("Boss " + p.boss + " 上次挑战结果不明，不重发");
    }
    remember(p.boss);
    state.pending = null;
    await commit();
  }

  async function readActivityTeam() {
    const reply = await request("role_gettargetteam", { targetId: roleId, teamType: ACTIVITY_TEAM, cCMonsterId: 0 });
    const team = reply.teamInfo;
    check(num(team?.roleId) === roleId && num(reply.cCMonsterId ?? 0) === 0, "未取得本角色的活动队伍");
    return readFormation(team.team ?? {}, team.weaponId, team.petUId);
  }

  async function confirmTeam(role, fighting) {
    let preset;
    try {
      preset = await request("presetteam_getinfo");
    } catch (error) {
      // Only an explicit locked-feature response permits the no-slot fallback.
      if (!/未解锁|未开启该功能|该功能未开启|未开放该功能/.test(String(error?.message))) throw error;
      preset = { presetTeamInfo: { roleId, presetTeamInfo: {} } };
    }
    const { team, source } = selectSlotOne(preset, role, roleId);
    const existing = await readActivityTeam();
    if (sameTeam(team, existing)) {
      if (state.teamPending) {
        delete state.teamPending;
        await commit();
      }
      details.push(source + "，活动阵容已一致");
      return team;
    }
    check(!fighting, "正在战斗且队伍不同，未改动进行中的阵容");
    check(!state.teamPending || state.teamPending !== day,
      "上次保存尚未确认，未重复写入，请在游戏活动内核对并保存目标队伍");
    // Recheck immediately before the activity-only write, then persist a separate intent.
    await pause(500);
    guard();
    state.teamPending = day;
    await commit();
    let receipt;
    try {
      receipt = await request("team_setteam", {
        teamType: ACTIVITY_TEAM, battleTeam: { ...team.battleTeam },
        lordWeaponId: team.lordWeaponId, petUId: team.petUId, cCMonsterId: 0,
      });
    } catch (error) {
      if (Number(error?.code) > 0) {
        delete state.teamPending;
        await commit();
        throw error;
      }
      if (!/超时|timeout/i.test(String(error?.message))) throw error;
      // A lost acknowledgement is recoverable only by a fresh, matching read. Never resend.
      log("活动阵容保存超时，仅读回核对", "warning");
    }
    if (receipt) verifyTeamReceipt(receipt, roleId, team);
    await pause(600);
    const after = await readActivityTeam();
    check(sameTeam(team, after), "回读的活动队伍与目标不一致，未发起挑战");
    delete state.teamPending;
    await commit();
    details.push(source + "，已同步活动队伍并核实");
    return team;
  }

  async function fightBoss(boss, role) {
    let t = bossState(info.bosses[boss], boss);
    if (day === 7 && touched(role, state, boss, t, info.map)) return;
    if (t.pass || at(info.map, boss, 8)) {
      details.push("Boss " + boss + " 已通关");
      return;
    }
    check(!at(info.map, boss, t.level) && num(t.maxWinCnt ?? 0) < t.level, "当前层与已领奖层冲突");
    const last = state.streak[boss];
    let streak = last?.floor === t.level ? last.count : 0;
    if (streak >= 3) {
      details.push("Boss " + boss + " 第" + t.level + "层已连败3次，本轮跳过");
      return;
    }
    // A global start counter is not a loss streak. Protect accounts already retried manually.
    if (day < 7 && !t.fighting && nonempty(t.curMonsterStateData) && info.used - (last?.used ?? 0) >= 3) {
      issue("Boss " + boss + " 已有至少3次未跟踪的开战且本层仍有残敌，无法还原手动连败，暂停挑战");
      return;
    }
    if (!targetTeam) targetTeam = await confirmTeam(role, t.fighting);
    const args = { actId: SKIN_ACT, towerType: boss };
    log("活动阵容已核实，挑战 Boss " + boss + " 第" + t.level + "层");
    while (!t.pass && streak < 3) {
      const cmd = t.fighting ? "towers_fight" : "towers_start";
      const floor = t.level;
      await pause(t.fighting ? battleDelay : 600);
      guard();
      state.pending = { day, cmd, boss, floor, used: info.used };
      remember(boss);
      await commit();
      const body = await request(cmd, args);
      if (cmd === "towers_start") {
        const fresh = towerSnapshot(body, info.season);
        const started = bossState(fresh.bosses[boss], boss);
        check(started.fighting && !started.pass && started.level === floor && fresh.used === info.used + 1,
          "开战后的层数或消耗未确认");
        starts++;
        t = started;
        info = fresh;
      } else {
        const { next, won } = fightOutcome(body, boss, floor, targetTeam);
        check(body.todayUseTickCnt == null || num(body.todayUseTickCnt) === info.used, "挑战次数发生意外变化");
        t = next;
        info.bosses[boss] = t;
        if (won) {
          wins++;
          streak = 0;
          info.map[boss * 1000 + floor] = true;
        } else {
          losses++;
          streak++;
        }
        state.streak[boss] = { count: streak, floor: t.level, used: info.used };
      }
      state.pending = null;
      await commit();
      if (cmd === "towers_fight" && streak) log("Boss " + boss + " 第" + floor + "层连败 " + streak + "/3", "warning");
    }
    if (t.pass) details.push("Boss " + boss + " 已通关8层");
    else warnings.push("Boss " + boss + " 第" + t.level + "层连败3次，已停止该 Boss");
  }

  async function drawAllEligible() {
    const eligible = day === 7 || at(info.map, day, 6) || num(info.bosses[day]?.maxWinCnt) >= 6;
    if (!eligible || (day < 7 && state.drawn.includes(day))) return;
    let before = quantity(await readRole());
    if (!before) {
      details.push("抽奖道具剩余0");
      return;
    }
    const limit = day === 7 ? before : 1;
    for (let i = 0; i < limit && before > 0; i++) {
      await pause(700);
      guard();
      state.draw = { day, before };
      await commit();
      const result = await request("activity_startactbingo", { actId: BINGO, lightNumber: 1 });
      check(Array.isArray(result.gridIdList) && result.gridIdList.length === 1
        && natural(result.gridIdList[0]), "缺少单抽格子回执");
      await pause(1100);
      let after = quantity(await readRole());
      if (after === before) {
        await pause(1400);
        after = quantity(await readRole());
      }
      check(after === before - 1, "单抽后库存未按预期减少1个，停止抽奖");
      markDrawn(day);
      await commit();
      draws++;
      before = after;
    }
    details.push("抽奖道具剩余" + before);
  }

  try {
    const role = await readRole();
    if (!claimRole(roleId)) return { status: "skipped", details: ["本批已处理同一角色"], warnings: [] };
    const ledger = progress(storage, roleId);
    state = ledger.state;
    save = ledger.save;
    info = await readInfo();
    if (state.draw) {
      if (quantity(role) === state.draw.before - 1) {
        markDrawn(state.draw.day);
        await commit();
        details.push("上次单抽已确认扣减");
      } else {
        issue("上次抽奖扣减未确认，保留未决记录");
      }
    }
    try {
      await reconcile();
      let refresh = false;
      for (const boss of day === 7 ? BOSSES : [day]) {
        guard();
        if (refresh) info = await readInfo();
        const old = wins + losses;
        await fightBoss(boss, role);
        refresh = wins + losses !== old;
      }
      if (day === 7 && !wins && !losses) details.push("没有可补打的 Boss");
    } catch (error) {
      issue(error);
    }
    // Independent of challenge eligibility. Includes leftover tickets on a no-target day 7.
    if (!stopped() && !state.draw) {
      try { await drawAllEligible(); }
      catch (error) { issue(error); }
    }
  } catch (error) {
    hardFailure = !stopped();
    if (!stopped()) issue(error);
  }
  if (stopped()) details.push("已停止");
  if (state?.teamPending === day && day) {
    verify = true;
    warnings.push("活动阵容保存待核验，未重复发送");
  }
  if (state?.pending || state?.draw) {
    verify = true;
    warnings.push((state.draw ? "抽奖" : "挑战") + "有未决请求，不自动重发");
  }
  const changed = wins + losses + draws + starts > 0;
  const status = stopped() ? "stopped" : hardFailure ? "failed" : verify && changed ? "partial"
    : warnings.length ? "warning" : changed ? "completed" : "skipped";
  details.unshift("第" + day + "天，开战" + starts + "次，" + wins + "胜" + losses + "败，已核实抽奖" + draws + "次");
  return { status, details, warnings, verificationRequired: verify };
}

// Use the existing non-combat connection opener for both manual and scoped scheduled runs.
const active = new WeakSet();
export async function runSkinBatch(deps, day) {
  const { selectedTokens, tokens, tokenStatus, tokenStore, shouldStop, isRunning, currentRunningTokenId } = deps;
  const ids = [...new Set(selectedTokens.value)];
  const roles = new Set(), results = [];
  if (!ids.length || active.has(tokenStore)) return results;
  active.add(tokenStore);
  const stopped = () => shouldStop.value || !!deps.skinDisposed?.();
  const claimRole = id => {
    if (roles.has(id)) return false;
    roles.add(id);
    return true;
  };
  const now = deps.skinNow ?? Date.now;
  const env = deps.skinEnv ?? globalThis;
  const run = async () => {
    for (const id of ids) {
      const token = tokens.value.find(t => t.id === id);
      const log = (line, type = "info") => deps.addLog({ time: new Date().toLocaleTimeString(), type,
        message: "[换皮闯关][" + safeError(token?.name || "未命名账号") + "] " + line });
      let opened = false, result;
      try {
        if (stopped()) result = { status: "stopped", details: ["手动停止"] };
        else if (!token) result = { status: "unavailable", details: ["账号已移除"] };
        else if (!day || skinEventDay(now()) !== day) result = { status: "skipped", details: ["已跨日，跳过本批剩余账号"] };
        else {
          tokenStatus.value[id] = "running";
          currentRunningTokenId.value = id;
          await deps.openStarConnection(id, stopped);
          opened = true;
          const client = tokenStore.getWebSocketClient(id);
          check(client, "未取得当前连接");
          const credential = token.token;
          result = await runSkinAccount({
            day, now, claimRole, stopped, log, storage: env.localStorage, expectedRole: token.roleId,
            checkConnection: () => tokenStore.getWebSocketClient(id) === client
              && tokens.value.some(t => t.id === id && t.token === credential),
            send: (cmd, args) => tokenStore.sendMessageWithPromise(id, cmd, args, 10000),
            pause: deps.skinPause,
            battleDelay: Math.max(1500, Number(deps.delayConfig?.battle) || 0),
            atomic: fn => withBrowserMutex("skin_2612251_save", fn, env),
          });
        }
      } catch (error) {
        result = { status: stopped() ? "stopped" : "failed", details: [safeError(error)] };
      } finally {
        if (opened) {
          try { await deps.closeStarConnection(id); }
          catch (error) {
            result.warnings = [...(result.warnings || []), "关闭连接失败，" + safeError(error)];
            if (["skipped", "completed"].includes(result.status)) result.status = "warning";
          }
        }
      }
      const { status, details, warnings = [], verificationRequired } = result;
      results.push(recordTaskResult(tokenStatus, id, status, details, warnings, { verificationRequired }));
      log([...details, ...warnings].join(" ｜ "), ["skipped", "completed"].includes(status) ? "info"
        : ["failed", "partial"].includes(status) ? "error" : "warning");
    }
  };
  try {
    isRunning.value = true;
    shouldStop.value = false;
    for (const id of ids) tokenStatus.value[id] = "waiting";
    await run();
    if (!stopped()) deps.message?.info?.("本期换皮闯关结束，已处理 " + results.length + " 个账号");
    return results;
  } finally {
    active.delete(tokenStore);
    currentRunningTokenId.value = null;
    isRunning.value = false;
  }
}
