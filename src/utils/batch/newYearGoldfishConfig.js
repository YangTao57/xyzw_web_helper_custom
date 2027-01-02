// 2701011 专用。档位全列出，自动消耗的目标不限制已达标的高档领奖。
import { BOXES } from "./boxPointsRuntime.js";

export const NEW_YEAR_GOLDFISH_ACTIVITY_ID = 2701011;
export const DEFAULT_TARGETS = Object.freeze({
  recruit: 3680, boxPoints: 92000, goldenRod: 1300, saltJar: 60, diamondSpend: 300000,
});
export const ROD_PRICE = 600;
export const BUY_BATCH = 50;
export const PACK_ITEM_ID = 5304;
export const PACK_OPEN_MAX = 999;
const tiers = (first, list) => Object.freeze(list.map((target, i) =>
  Object.freeze({ missionId: first + i, target })));

export const MISSION_TIERS = Object.freeze({
  1: tiers(101, [80, 160, 240, 320, 400, 560, 720, 880, 1040, 1200,
    1440, 1680, 1920, 2160, 2400, 2720, 3040, 3360, 3680, 4000]),
  2: tiers(121, [2000, 4000, 6000, 8000, 10000, 14000, 18000, 22000, 26000, 30000,
    36000, 42000, 48000, 54000, 60000, 68000, 76000, 84000, 92000, 100000]),
  3: tiers(141, [25, 50, 75, 125, 175, 225, 300, 375, 450, 525,
    625, 725, 825, 925, 1050, 1175, 1300, 1450, 1600, 1750]),
  4: tiers(161, Array.from({ length: 20 }, (_, i) => 3 * (i + 1))),
  5: tiers(181, [10000, 20000, 30000, 40000, 50000, 70000, 90000, 110000, 130000, 150000,
    180000, 210000, 240000, 270000, 300000, 340000, 380000, 420000, 460000, 500000]),
});

// 复用积分面值。此活动没有普通积分开箱的木箱保留量和十连限制。
export const BOX_PRIORITY = Object.freeze([2004, 2003, 2002, 2001].map(itemId =>
  Object.freeze({ itemId, points: BOXES.find(b => b.id === itemId).points })));

export function uint(value, name) {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(name + "缺失或异常");
  return n;
}

export function calcDiamondBuyPlan(currentSpend, targetSpend, currentDiamond) {
  const needDiamond = Math.max(0, uint(targetSpend, "金砖目标") - uint(currentSpend, "累计金砖"));
  const buyCount = Math.ceil(needDiamond / ROD_PRICE);
  const costDiamond = uint(buyCount * ROD_PRICE, "购竿费用");
  return { needDiamond, buyCount, costDiamond, reached: !needDiamond,
    canBuy: buyCount > 0 && uint(currentDiamond, "金砖余额") >= costDiamond };
}

export function getClaimableMissionIds(state, tiers = MISSION_TIERS) {
  const ids = [];
  for (const [key, rows] of Object.entries(tiers)) {
    const progress = uint(state?.task?.[key] ?? 0, "任务进度");
    for (const { target, missionId } of rows) {
      const mark = state?.record?.[missionId];
      if (progress >= target && (mark === undefined || mark === 0 || mark === "0"))
        ids.push(missionId);
    }
  }
  return ids;
}

// 服务端 item_openbox 数量校验规则：
// 库存 >= 上限（铂金/黄金/青铜 30、木质 100）时仅允许上限或 10；
// 库存 10..上限-1 时仅允许 10；库存 1..9 时必须一次开完剩余全部（number === stock），拆开 1 个会报 400122。
export function legalOpenNumbers(itemId, stock) {
  const s = uint(stock, "宝箱库存");
  if (!s) return [];
  if (s < 10) return [s];
  const maxStep = itemId === 2001 ? 100 : 30;
  return s >= maxStep ? [maxStep, 10] : [10];
}

export function nextBox(inventory, remaining) {
  const rem = uint(remaining, "剩余积分");
  if (!rem) return null;
  let overflow = null;
  for (const { itemId, points } of BOX_PRIORITY) {
    const stock = uint(inventory[itemId] ?? 0, "宝箱库存");
    if (!stock) continue;
    const steps = legalOpenNumbers(itemId, stock);
    const fit = steps.find(step => step * points <= rem);
    if (fit) return { itemId, number: fit, points };
    // 所有合法档位都超过缺口时，取最小合法档位中溢出积分最少的一笔。
    const cand = { itemId, number: steps[steps.length - 1], points };
    if (!overflow || cand.number * cand.points < overflow.number * overflow.points) overflow = cand;
  }
  return overflow;
}

// 原积分开箱执行器每批领奖后回读，没有提供轮内游标或逐档返还表。
// 完整一圈花 500 分，返青铜 2、黄金 2、铂金 4（钻石箱不计分）。
// boxPoint 是可兑换余额，不能直接加到活动进度。未满一圈的奖励只认实收。
// 对整圈模型，按优先级开完所有箱的积分和与批次划分无关。
const CYCLE = 500;
const RETURNS = { 2004: 4, 2003: 2, 2002: 2, 2001: 0 };
const RETURN_POINTS = BOX_PRIORITY.reduce((n, b) => n + RETURNS[b.itemId] * b.points, 0);
export function simulateBoxReachablePoints(inventory, currentBoxPoint, targetDeltaPoints) {
  const stockPoints = BOX_PRIORITY.reduce((sum, { itemId, points }) =>
    uint(sum + uint(inventory[itemId] ?? 0, "宝箱库存") * points, "库存积分"), 0);
  const pool = uint(uint(currentBoxPoint, "轮次积分") + stockPoints, "可兑换积分");
  // 第一圈要满 500，以后每多一圈净耗 240。等价于逐圈将返箱开完再兑换。
  const cycles = pool < CYCLE ? 0 : 1 + Math.floor((pool - CYCLE) / (CYCLE - RETURN_POINTS));
  const maxPoints = uint(stockPoints + cycles * RETURN_POINTS, "保底可达积分");
  return { stockPoints, cycles, maxPoints, canReach: maxPoints >= uint(targetDeltaPoints, "积分缺口") };
}

export function bestReachableTier(key, currentProgress, maxTarget, maxAchievable) {
  const cur = uint(currentProgress, "当前进度");
  const cap = Math.min(uint(maxTarget, "目标上限"), uint(maxAchievable, "可达上限"));
  const rows = MISSION_TIERS[key] ?? [];
  let best = null;
  for (const { target } of rows) {
    if (target > cur && target <= cap) best = target;
  }
  return best;
}
