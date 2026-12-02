import { safeError } from "../campReadOnly.js";

const HERO = "hero_heroupgradestar";
const FACTION = "book_batchupgrade";
const BOOK = "book_upgrade";
const gaps = { [HERO]: 4000, [FACTION]: 3000, [BOOK]: 2000 };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clubs = { 魏国: 1, 蜀国: 2, 吴国: 3, 群雄: 4 };
const clubNames = ["", "魏", "蜀", "吴", "群"];

function checkStop(stopped) {
  if (stopped()) throw Object.assign(new Error("用户停止"), { stopped: true });
}

// One queue for both buttons and all their accounts in this page.
// Time starts when the preceding write settles, including errors and timeouts.
export function createStarWriteQueue({ now = Date.now, pause = sleep } = {}) {
  let tail = Promise.resolve(), lastEnd = -Infinity, lastGap = 0;
  return (cmd, stopped, action) => {
    const delay = gaps[cmd];
    if (!delay) throw new Error("未知升星操作");
    const run = tail.then(async () => {
      checkStop(stopped);
      const remaining = lastEnd + Math.max(delay, lastGap) - now();
      if (remaining > 0) await pause(remaining);
      checkStop(stopped);
      try { return await action(); }
      finally { lastEnd = now(); lastGap = delay; }
    });
    tail = run.catch(() => {});
    return run;
  };
}
const sharedQueue = createStarWriteQueue();

// Only role ID, operation and pre-write star values survive an interrupted run.
export function createStarIntentStore(storage) {
  const memory = new Map();
  const key = (role, mode) => "xyzw_star_pending_v1:" + role + ":" + mode;
  return {
    get(role, mode) {
      const k = key(role, mode);
      let raw;
      try { raw = storage?.getItem(k); } catch { storage = null; }
      return raw ? JSON.parse(raw) : memory.get(k);
    },
    set(role, mode, note) {
      const k = key(role, mode);
      if (note) memory.set(k, note); else memory.delete(k);
      try {
        if (note) storage?.setItem(k, JSON.stringify(note));
        else storage?.removeItem(k);
      } catch { storage = null; }
    },
  };
}
let browserStorage;
try { browserStorage = globalThis.localStorage; } catch { /* restricted browser */ }
const sharedIntents = createStarIntentStore(browserStorage);

// The index is the current star. Advancing to 1–5/6–10/11–15/16–20/21–30
// costs 8/40/80/200/400 of this hero's own shards. Validate the actual spend.
const tierCosts = [8, 40, 80, 200, 400, 400];
const maxStar = tierCosts.length * 5;
function nextCost(star) { return tierCosts[Math.floor(star / 5)]; }

const isMap = value => value !== null && typeof value === "object" && !Array.isArray(value);
function natural(value, label) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(label + "数值缺失或无效");
  return value;
}
function unpack(reply) {
  if (reply?.code != null && reply.code !== 0) throw new Error("服务器错误 " + reply.code);
  return reply?.data?.role ?? reply?.role;
}
function snapshot(reply, mode, expectedRole, catalog) {
  const role = unpack(reply);
  const roleId = natural(role?.roleId, "角色ID");
  if (!roleId || (expectedRole && String(roleId) !== String(expectedRole))) throw new Error("角色身份不匹配");
  if (!isMap(role.heroes) || !Object.keys(role.heroes).length || (mode === "hero" && !isMap(role.items))) {
    throw new Error("角色完整查询缺少英雄或碎片清单");
  }
  const heroes = new Map();
  for (const [key, row] of Object.entries(role.heroes)) {
    const id = natural(key, "英雄ID");
    if (!id || !isMap(row) || (row.heroId && natural(row.heroId, "英雄ID") !== id)) throw new Error("英雄字段与名单不匹配");
    if (row.star === undefined && row.bookStar === undefined && !row.heroId && !row.level && !row.power) {
      throw new Error("英雄 " + id + " 缺少可核验的角色字段");
    }
    // BON can omit default zero fields in a complete role_getroleinfo body.
    // Never use this default for the sparse role included in a write receipt.
    const star = natural(row.star === undefined ? 0 : row.star, "英雄 " + id + " 星级");
    const book = natural(row.bookStar === undefined ? 0 : row.bookStar, "英雄 " + id + " 图鉴");
    const item = role.items?.[key];
    let qty = 0;
    if (mode === "hero" && item !== undefined) {
      if (!isMap(item) || (item.itemId && natural(item.itemId, "碎片ID") !== id)) throw new Error("碎片与英雄 " + id + " 不匹配");
      qty = natural(item.quantity === undefined ? 0 : item.quantity, "英雄 " + id + " 碎片");
    }
    const club = Number(row.club);
    heroes.set(id, { id, star, book, qty, club: (Number.isInteger(club) && club >= 1 && club <= 4 ? club : clubs[catalog[id]?.type]) || 0 });
  }
  return { roleId, heroes };
}

const rows = state => [...state.heroes.values()];
const needsHero = hero => hero.star < maxStar && hero.qty >= nextCost(hero.star);
const needsBook = hero => hero.book < hero.star;
function remaining(state, mode) {
  if (!state) return "剩余未取得";
  const todo = rows(state).filter(mode === "hero" ? needsHero : needsBook);
  const details = todo.map(h => mode === "hero"
    ? h.id + "（" + h.star + "星，碎片" + h.qty + "）"
    : h.id + "（图鉴" + h.book + "/" + h.star + "）");
  return "可升余项 " + todo.length + (details.length ? "：" + details.join("、") : "");
}

export async function runStarAccount({ mode, send, expectedRole, catalog = {}, stopped = () => false,
  write = sharedQueue, pause = sleep, intents = sharedIntents, log = () => {} }) {
  if (mode !== "hero" && mode !== "book") throw new Error("未知升星任务");
  let state, roleKey = expectedRole, attempts = 0, pending = "", latestKnown = false;
  const upgraded = new Set(), changes = [];
  let recovery = "";
  const names = id => (catalog[id]?.name ? catalog[id].name + " " : "") + id;
  // Retry only the read. A role switch or a malformed snapshot cannot authorize a write.
  const read = async () => {
    let reply;
    try { reply = await send("role_getroleinfo", {}); }
    catch { await pause(1000); reply = await send("role_getroleinfo", {}); }
    const next = snapshot(reply, mode, roleKey, catalog);
    roleKey = next.roleId;
    return next;
  };
  const change = (id, from, to, suffix = "") => {
    upgraded.add(id);
    const line = names(id) + " " + from + "→" + to;
    changes.push(line); log("已确认 " + line + suffix, "success");
  };

  async function submit(cmd, args, targets, label) {
    const previous = state;
    let receipt, failure;
    await write(cmd, stopped, async () => {
      checkStop(stopped);
      const targetsBefore = targets.map(id => {
        const hero = previous.heroes.get(id);
        return [id, cmd === HERO ? hero.star : hero.book, cmd === HERO ? hero.star + 1 : hero.star];
      });
      intents.set(roleKey, mode, { cmd, label, targets: targetsBefore });
      pending = label;
      attempts++;
      latestKnown = false;
      try { receipt = await send(cmd, args); }
      catch (error) {
        failure = error;
        if (error?.code > 0) intents.set(roleKey, mode, null);
      }
    });
    // Even after Stop, finish verifying an already submitted write.
    const field = cmd === HERO ? "star" : "book";
    const moved = (id, next) => {
      const after = next.heroes.get(id);
      return !!after && after[field] > previous.heroes.get(id)[field];
    };
    const refresh = async () => {
      latestKnown = false;
      try { state = await read(); latestKnown = true; }
      catch (error) {
        const why = failure ? "写入：" + safeError(failure) + "；" : "";
        throw new Error(why + "状态回读：" + safeError(error));
      }
      for (const id of targets) {
        if (!state.heroes.has(id)) throw new Error("回读缺少原目标 " + id);
      }
    };
    await refresh();
    const confirmedChange = () => targets.some(id => moved(id, state));
    if (!confirmedChange() && (failure || cmd !== FACTION)) {
      await pause(1000);
      await refresh();
    }
    const delta = unpack(receipt)?.heroes ?? {};
    const audit = new Set(targets);
    if (cmd === FACTION) {
      // An unknown hero may also be upgraded by a known faction's batch.
      for (const h of rows(previous)) {
        if (!h.club && needsBook(h) && moved(h.id, state)) audit.add(h.id);
      }
    }
    for (const id of audit) {
      const from = previous.heroes.get(id), to = state.heroes.get(id);
      const wireStar = delta[id]?.[cmd === HERO ? "star" : "bookStar"];
      if (wireStar > 0 && Number(wireStar) !== to[field]) throw new Error("回执与回读星级不一致，英雄 " + id);
      if (to[field] < from[field]) throw new Error("回读星级回退，英雄 " + id);
      if (!moved(id, state)) continue;
      change(id, from[field], to[field], cmd === HERO ? "，碎片 " + from.qty + "→" + to.qty : "");
      if (cmd === HERO && (to.star !== from.star + 1 || from.qty - to.qty !== nextCost(from.star))) {
        throw new Error("英雄 " + id + " 碎片实耗 " + (from.qty - to.qty) + "，预计 " + nextCost(from.star) + "，已停止后续升星");
      }
      if (cmd !== HERO && to.book > to.star) throw new Error("图鉴高于当前英雄星级，英雄 " + id);
    }
    if (failure) {
      // An explicitly rejected or partially confirmed faction request keeps the error.
      const settled = cmd === FACTION ? confirmedChange() && targets.every(id => !needsBook(state.heroes.get(id))) : confirmedChange();
      if (!settled || failure?.code > 0) throw new Error(safeError(failure));
      log(label + " 回包中断，已由完整角色回读确认", "warning");
    } else if (cmd !== FACTION && !confirmedChange()) {
      throw new Error("两次回读均未见目标星级提升");
    }
    intents.set(roleKey, mode, null);
    pending = "";
  }

  function outcome(status, warning = "") {
    const summary = "已确认 " + upgraded.size + " 名，" + changes.length + " 项星级变化，发送 " + attempts + " 次";
    const left = latestKnown ? remaining(state, mode) : "剩余待回读";
    const details = [summary, left];
    if (recovery) details.push(recovery);
    if (changes.length) details.push(changes.join("、"));
    if (warning) details.push(warning);
    return { status, details, warnings: warning ? [warning] : [], verificationRequired: Boolean(warning) };
  }

  try {
    checkStop(stopped);
    state = await read(); latestKnown = true;
    const note = intents.get(roleKey, mode);
    if (note) {
      if (!gaps[note.cmd] || !Array.isArray(note.targets) || !note.targets.length) throw new Error("上次升星记录不完整");
      const levels = fresh => note.targets.map(([id]) => {
        const hero = fresh.heroes.get(id);
        if (!hero) throw new Error("上次未决英雄 " + id + " 已不在角色清单中");
        return mode === "hero" ? hero.star : hero.book;
      });
      let observed = levels(state);
      const settled = () => note.targets.every(([, before, goal], i) =>
        note.cmd === FACTION ? observed[i] >= goal : observed[i] > before);
      if (!settled()) {
        await pause(2000);
        const earlier = observed;
        latestKnown = false;
        state = await read(); latestKnown = true;
        observed = levels(state);
        if (!settled()) {
          const stable = observed.every((value, i) => value === earlier[i] && value >= note.targets[i][1]);
          if (stable) intents.set(roleKey, mode, null);
          const unresolved = note.targets.filter(([, , goal], i) => observed[i] < goal).map(([id]) => id);
          throw new Error("上次" + note.label + "仍有未确认目标 " + unresolved.join("、")
            + (stable ? "；两次完整回读稳定，本次仅核验。再次启动时按最新状态处理" : "；回读仍在变化，保留记录"));
        }
      }
      intents.set(roleKey, mode, null);
      recovery = "上次" + note.label + "已由当前角色状态确认";
      log(recovery);
    }
    if (mode === "hero") {
      for (;;) {
        checkStop(stopped);
        const target = rows(state).find(needsHero);
        if (!target) break;
        await submit(HERO, { heroId: target.id }, [target.id], "英雄 " + names(target.id));
      }
      const unsupported = rows(state).filter(h => h.star > maxStar);
      if (unsupported.length) throw new Error("星级超出已知消耗表：" + unsupported.map(h => h.id + "（" + h.star + "星）").join("、"));
    } else {
      for (let club = 1; club <= 4; club++) {
        checkStop(stopped);
        const waiting = rows(state).filter(h => needsBook(h) && h.club === club);
        if (!waiting.length) continue;
        const label = clubNames[club] + "阵营图鉴";
        const count = changes.length;
        log(label + "一键升星");
        await submit(FACTION, { club, isArtifact: false, isSkin: false }, waiting.map(h => h.id), label);
        log(label + "回读确认 " + (changes.length - count) + " 名");
      }
      for (;;) {
        checkStop(stopped);
        const target = rows(state).find(needsBook);
        if (!target) break;
        await submit(BOOK, { heroId: target.id }, [target.id], "单点图鉴 " + names(target.id));
      }
    }
    checkStop(stopped);
    return outcome(changes.length ? "completed" : "skipped");
  } catch (error) {
    const reason = (pending ? pending + "；" : "") + safeError(error);
    if (error?.stopped || stopped()) return outcome("stopped", pending ? "在途结果待核验：" + reason : "");
    return outcome(changes.length ? "partial" : "warning", "待核验：" + reason);
  }
}
