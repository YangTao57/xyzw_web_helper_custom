import {
  ACCELERATED_MARCH_CHECK_MS,
  SALT_TEST_PHASES,
  ACCELERATION_RETRY_GAP_MS,
  MAX_MARCH_BUILDING_HOPS,
  MIN_ACCELERATE_REMAINING_MS,
  MIN_ACCELERATION_NET_REDUCTION_MS,
  MIN_MARCH_MS,
  pick,
  samePosition,
  assertBattlefieldActive,
} from './model.js';

// SALT_TEST_V3_20261127
// 实操日志 server-monitor-main-1794658322542.json 已证实加速命令：
// cmd = "war_speedup", params = { battlefieldId, marchId }
// V3 严格核验：扣除自然时间流逝后确认净缩减 >= 3000ms 才判加速成功；无法读取或未明显缩短一律保守回退；
// P4 将加速次数及复查下限绑定到行军发出时段，跳数仍用于未确认时的保守等待。

const numeric = value => {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value))) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
};

function extractEndTimeMs(entry, nowMs) {
  if (!entry || typeof entry !== 'object') return null;
  for (const key of ['endTime', 'arriveTime', 'endAt', 'finishTime', 'reachTime']) {
    const raw = numeric(entry[key]);
    if (raw == null || raw <= 0) continue;
    return raw > 1e12 || nowMs < 1e11 ? raw : raw * 1000;
  }
  return null;
}

function normalizeRemainingMs(entry, nowMs) {
  if (!entry || typeof entry !== 'object') return null;
  for (const key of ['remainMs', 'leftMs', 'remainingMs']) {
    const val = numeric(entry[key]);
    if (val != null && val >= 0) return val;
  }
  for (const key of ['remainTime', 'leftTime', 'remainingSec', 'remainSec']) {
    const val = numeric(entry[key]);
    if (val != null && val >= 0) return val > 10000 ? val : val * 1000;
  }
  const endMs = extractEndTimeMs(entry, nowMs);
  if (endMs != null) return Math.max(0, endMs - nowMs);
  return null;
}

// 新行军只读出发时冻结的策略，重连时不重新按当前钟点计算。
function confirmedWaitMs(record, remainingMs) {
  const floor = SALT_TEST_PHASES[record?.marchPhase]?.minCheckMs ?? ACCELERATED_MARCH_CHECK_MS;
  const remaining = Number(remainingMs);
  return Number.isFinite(remaining) ? Math.max(floor, remaining) : floor;
}

export function resolveMaxAccelerationAttempts(record) {
  const policy = SALT_TEST_PHASES[record?.marchPhase];
  if (policy?.maxAccelerations) return policy.maxAccelerations;
  // 无时段标记的旧版在途行军保持旧预算。
  const hops = Math.min(MAX_MARCH_BUILDING_HOPS, Math.max(1, Number(record?.target?.buildingHops) || 1));
  return hops >= 2 ? 2 : 1;
}

export function computeConservativeWaitMs(record, remainingMs = null) {
  const hops = Math.min(MAX_MARCH_BUILDING_HOPS, Math.max(1, Number(record?.target?.buildingHops) || 1));
  const baseMs = MIN_MARCH_MS * hops;
  if (remainingMs != null && Number.isFinite(remainingMs) && remainingMs > baseMs) {
    return remainingMs;
  }
  return baseMs;
}

/**
 * 从 war_startmarch 回包及 snapshot.marches 中提取本角色当前行军的 marchId、剩余时间与绝对到达时间戳。
 */
export function inspectOwnMarch(snapshot, roleCodeId, response = null, nowMs = Date.now(), expected = {}) {
  const self = String(roleCodeId);
  const direct = pick(response, 'march') || response;
  const directId = numeric(pick(response, 'marchId') ?? pick(response, 'march')?.id);
  const pinned = numeric(expected.marchId);
  const wanted = pinned ?? directId;
  const marches = Object.entries(snapshot?.marches || {});
  const missing = { found: false, marchId: null, remainingMs: null, endTimeMs: null,
    source: 'none', rawKeys: [], marchCount: marches.length };
  if (pinned != null && directId != null && pinned !== directId) return missing;
  const owner = entry => entry?.roleCodeId ?? entry?.roleId ?? entry?.codeId ?? entry?.ownerId;
  const destination = entry => entry?.to ?? entry?.target;
  const compatible = entry => (owner(entry) == null || String(owner(entry)) === self)
    && (!expected.target || !destination(entry) || samePosition(expected.target, destination(entry)));
  if (directId != null && !compatible(direct)) return missing;
  let matches;
  if (wanted != null) {
    matches = marches.filter(([key, entry]) => numeric(entry?.marchId ?? entry?.id ?? key) === wanted);
    if (matches.length > 1 || (matches.length && !compatible(matches[0][1]))) return missing;
  } else {
    matches = marches.filter(([, entry]) => String(owner(entry)) === self && compatible(entry)
      && (!expected.target || samePosition(expected.target, destination(entry))));
    if (matches.length !== 1) return missing;
  }
  const [key, entry] = matches[0] || [];
  const marchId = wanted ?? numeric(entry?.marchId ?? entry?.id ?? key);
  const matchedDirect = directId === marchId && compatible(direct) ? direct : null;
  if (marchId == null || (!entry && !matchedDirect)) return missing;
  const remaining = [normalizeRemainingMs(entry, nowMs), normalizeRemainingMs(matchedDirect, nowMs)].filter(v => v != null);
  return { found: true, marchId, remainingMs: remaining.length ? Math.min(...remaining) : null,
    endTimeMs: extractEndTimeMs(entry, nowMs) ?? extractEndTimeMs(matchedDirect, nowMs),
    source: entry ? 'snapshot.marches' : 'startmarch-response',
    rawKeys: Object.keys(entry || matchedDirect || {}), marchCount: marches.length };
}

/**
 * 评估本次行军是否满足加速条件：
 * 1. 以本次行军保存的时段决定次数上限；
 * 2. 必须取得有效 marchId 与剩余时间（否则失败关闭，不盲目消耗道具）；
 * 3. 剩余时间 <= 10 秒时不加速。
 */
export function evaluateAcceleration({ record, marchInfo, enabled = true, maxAttempts = null }) {
  if (!enabled) {
    return { shouldAccelerate: false, reason: 'acceleration-disabled' };
  }
  const allowedMax = Math.max(1, Number(maxAttempts) || resolveMaxAccelerationAttempts(record));
  const usedAttempts = Number(record?.accelerationAttempts)
    || (record?.accelerationAttempted || record?.accelerationIntentAt ? 1 : 0);
  if (usedAttempts >= allowedMax || record?.accelerationAttempted) {
    return { shouldAccelerate: false, reason: 'already-attempted-for-current-march', usedAttempts, allowedMax };
  }
  if (usedAttempts > (Number(record?.accelerationConfirmedCount) || 0) || record?.pendingAcceleration) {
    return { shouldAccelerate: false, reason: 'previous-acceleration-unverified' };
  }
  if (!marchInfo?.found || marchInfo.marchId == null) {
    return { shouldAccelerate: false, reason: 'march-id-unavailable' };
  }
  if (marchInfo.remainingMs == null) {
    return { shouldAccelerate: false, reason: 'remaining-time-unavailable' };
  }
  if (marchInfo.remainingMs <= MIN_ACCELERATE_REMAINING_MS) {
    return { shouldAccelerate: false, reason: 'remaining-time-below-10s' };
  }
  return {
    shouldAccelerate: true,
    marchId: marchInfo.marchId,
    remainingMs: marchInfo.remainingMs,
    attemptIndex: usedAttempts + 1,
    allowedMax,
    reason: 'eligible',
  };
}

/**
 * 计算加速净缩减量（扣除自然时间流逝）：
 * - 优先比较绝对到达时间戳 endTimeMs 的提前量；
 * - 否则比较 (before.remainingMs - after.remainingMs) - elapsedMs。
 */
export function computeAccelerationNetReductionMs(beforeInfo, afterInfo, elapsedMs = 0) {
  if (beforeInfo?.endTimeMs != null && afterInfo?.endTimeMs != null) {
    return beforeInfo.endTimeMs - afterInfo.endTimeMs;
  }
  if (beforeInfo?.remainingMs != null && afterInfo?.remainingMs != null) {
    return (beforeInfo.remainingMs - afterInfo.remainingMs) - Math.max(0, Number(elapsedMs) || 0);
  }
  return null;
}

/**
 * 计算行军等待截止时间戳：
 * - 确认加速有效时：从最后一次确认有效的加速起，等待时段下限与服务端剩余时间中的较大值；
 * - 未加速或加速无法确认时：按保守等待时间（1跳 120s / 2跳 240s，且不小于已知真实剩余时间）。
 */
export function computeMarchCheckDeadlineMs(record) {
  if (record?.marchWaitMs === 0) return Number(record.marchStartedAt) || 0;
  if (record?.accelerationSucceeded && record?.acceleratedAt) {
    return Number(record.acceleratedAt) + confirmedWaitMs(record, record.marchRemainingAfterMs);
  }
  const waitMs = record?.marchWaitMs ?? computeConservativeWaitMs(record, record?.marchRemainingBeforeMs ?? null);
  return (Number(record?.marchStartedAt) || 0) + waitMs;
}

/**
 * 执行受控行军加速：
 * - 北京时间 20:10 前出发最多两次，之后最多一次，两次间隔至少 3000ms；
 * - 每次发包前先持久化 accelerationIntentAt 与 accelerationAttempts（超时/结果不明绝不重发）；
 * - 扣除自然时间流逝后，仅当净缩减 >= 3000ms 才认定 effectConfirmed 与 succeeded；
 * - 若第 1 次失败、超时或无法确认缩短，立即保守回退，不再发第 2 次加速。
 */
export async function tryAccelerateMarch({
  session,
  record,
  save,
  now = Date.now,
  sleep = null,
  signal = null,
  diagnostic = null,
  startMarchResponse = null,
  enableAcceleration = true,
}) {
  const maxAttempts = resolveMaxAccelerationAttempts(record);
  const trace = (event, detail) => diagnostic?.record(event, {
    battlefieldId: session.battlefieldId, roleCodeId: session.roleCodeId,
    target: record.target, maxAttempts, marchPhase: record.marchPhase ?? 'legacy',
    minCheckMs: confirmedWaitMs(record, 0), ...detail,
  });
  const inspect = response => inspectOwnMarch(session.snapshot, session.roleCodeId, response, now(),
    { marchId: record.marchId, target: record.target });
  const ensureActive = () => {
    if (signal?.aborted) throw Object.assign(new Error('盐场测试已停止'), { stopped: true });
    assertBattlefieldActive(session.snapshot);
  };
  const verify = (intent, after, at) => {
    if (!after.found || after.marchId !== intent.marchId || after.remainingMs == null) return false;
    const reduction = computeAccelerationNetReductionMs(intent, after, at - intent.at);
    if (reduction == null || reduction < MIN_ACCELERATION_NET_REDUCTION_MS) return false;
    save({ state: 'waiting_arrival', accelerationSucceeded: true, accelerationEffectConfirmed: true,
      accelerationConfirmedCount: intent.attempt, pendingAcceleration: null,
      accelerationAttempted: intent.attempt >= maxAttempts, acceleratedAt: at,
      marchRemainingAfterMs: after.remainingMs, marchWaitMs: confirmedWaitMs(record, after.remainingMs),
      accelerationError: null });
    return true;
  };
  let response = startMarchResponse;
  if (record.pendingAcceleration) {
    ensureActive();
    const intent = record.pendingAcceleration;
    const after = inspect(null);
    if (!verify(intent, after, now())) {
      trace('march.acceleration.check', { reason: 'pending-acceleration-unverified', marchId: intent.marchId });
      return { accelerated: Boolean(record.accelerationSucceeded), reason: 'previous-acceleration-unverified' };
    }
  }

  while (true) {
    ensureActive();
    const used = Number(record.accelerationAttempts) || 0;
    if (used > 0 && used < maxAttempts && used === record.accelerationConfirmedCount && !record.accelerationAttempted) {
      const remainingGap = Math.max(record.acceleratedAt || 0, record.accelerationIntentAt || 0) + ACCELERATION_RETRY_GAP_MS - now();
      if (remainingGap > 0) {
        if (!sleep) return { accelerated: Boolean(record.accelerationSucceeded), reason: 'waiting-for-next-acceleration' };
        await sleep(remainingGap, signal);
      }
      await session.refresh();
      ensureActive();
    }
    if (session.role?.state !== 'march') return { accelerated: Boolean(record.accelerationSucceeded), reason: 'role-not-marching' };
    const before = inspect(response);
    response = null;
    const decision = evaluateAcceleration({ record, marchInfo: before, enabled: enableAcceleration, maxAttempts });
    trace('march.acceleration.check', { marchInfo: before, decision });
    if (!decision.shouldAccelerate) {
      if (!record.accelerationSucceeded) save({ marchWaitMs: computeConservativeWaitMs(record, before.remainingMs) });
      return { accelerated: Boolean(record.accelerationSucceeded), reason: decision.reason };
    }
    const intent = { marchId: before.marchId, at: now(), remainingMs: before.remainingMs,
      endTimeMs: before.endTimeMs, attempt: decision.attemptIndex };
    save({ state: 'accelerating', marchId: intent.marchId, accelerationIntentAt: intent.at,
      pendingAcceleration: intent, accelerationAttempts: intent.attempt, accelerationMaxAttempts: maxAttempts,
      accelerationAttempted: intent.attempt >= maxAttempts, marchRemainingBeforeMs: before.remainingMs,
      marchWaitMs: computeConservativeWaitMs(record, before.remainingMs) });
    trace('march.acceleration.request', { marchId: intent.marchId, attempt: intent.attempt, remainingBeforeMs: before.remainingMs });
    let reply;
    try {
      ensureActive();
      reply = await session.send('war_speedup', { marchId: intent.marchId });
      await session.refresh();
      ensureActive();
    } catch (error) {
      if (signal?.aborted || error.battlefieldEnded) throw error;
      save({ state: 'waiting_arrival', accelerationAttempted: true, accelerationError: error.message,
        pendingAcceleration: error.serverRejected ? null : intent });
      trace('march.acceleration.response', { marchId: intent.marchId, attempt: intent.attempt,
        effectConfirmed: false, serverRejected: Boolean(error.serverRejected), message: error.message });
      return { accelerated: Boolean(record.accelerationSucceeded), reason: 'acceleration-unconfirmed' };
    }
    const after = inspect(reply);
    const at = now();
    const effectConfirmed = verify(intent, after, at);
    trace('march.acceleration.response', { marchId: intent.marchId, attempt: intent.attempt,
      effectConfirmed, remainingBeforeMs: before.remainingMs, remainingAfterMs: after.remainingMs,
      checkAt: computeMarchCheckDeadlineMs(record),
      netReductionMs: computeAccelerationNetReductionMs(before, after, at - intent.at) });
    if (!effectConfirmed) {
      save({ state: 'waiting_arrival', accelerationAttempted: true, accelerationError: '当前行军的加速效果待核验，等待到达' });
      return { accelerated: Boolean(record.accelerationSucceeded), reason: 'acceleration-effect-unverifiable' };
    }
    if (intent.attempt >= maxAttempts || after.remainingMs <= MIN_ACCELERATE_REMAINING_MS) {
      return { accelerated: true, effectConfirmed: true, confirmedCount: intent.attempt };
    }
  }
}
