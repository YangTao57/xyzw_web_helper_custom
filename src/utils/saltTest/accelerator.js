import {
  ACCELERATED_MARCH_CHECK_MS,
  MIN_ACCELERATE_REMAINING_MS,
  MIN_MARCH_MS,
  pick,
} from './model.js';

// SALT_TEST_V2_20261126
// 实操日志 server-monitor-main-1794658322542.json 已证实加速命令：
// cmd = "war_speedup", params = { battlefieldId, marchId }
// 由于实操日志中 war_* 为 ws-noresp，marchId 与剩余时间在回包/marches 中的精确字段仍按保守提取 + 失败关闭处理。

const numeric = value => {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value))) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
};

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
  for (const key of ['endTime', 'arriveTime', 'endAt', 'finishTime', 'reachTime']) {
    const raw = numeric(entry[key]);
    if (raw == null || raw <= 0) continue;
    const endMs = raw > 1e12 || nowMs < 1e11 ? raw : raw * 1000;
    return Math.max(0, endMs - nowMs);
  }
  return null;
}

/**
 * 从 war_startmarch 回包及 snapshot.marches 中提取本角色当前行军的 marchId 与剩余时间。
 */
export function inspectOwnMarch(snapshot, roleCodeId, startMarchResponse = null, nowMs = Date.now()) {
  const selfId = String(roleCodeId);
  const directMarchId = numeric(
    pick(startMarchResponse, 'marchId')
    ?? pick(startMarchResponse, 'march')?.id
    ?? pick(startMarchResponse, 'march')?.marchId,
  );
  const directRemainingMs = normalizeRemainingMs(
    pick(startMarchResponse, 'march') || startMarchResponse,
    nowMs,
  );

  const marches = snapshot?.marches && typeof snapshot.marches === 'object' ? snapshot.marches : {};
  let matchedEntry = null;
  let matchedKey = null;

  if (directMarchId != null && marches[String(directMarchId)]) {
    matchedKey = String(directMarchId);
    matchedEntry = marches[matchedKey];
  } else {
    for (const [key, entry] of Object.entries(marches)) {
      if (!entry || typeof entry !== 'object') continue;
      const owner = entry.roleCodeId ?? entry.roleId ?? entry.codeId ?? entry.ownerId;
      if (owner != null && String(owner) === selfId) {
        matchedKey = key;
        matchedEntry = entry;
        break;
      }
    }
  }

  const marchId = directMarchId
    ?? numeric(matchedEntry?.marchId ?? matchedEntry?.id ?? matchedKey);
  const remainingMs = normalizeRemainingMs(matchedEntry, nowMs) ?? directRemainingMs;

  return {
    found: marchId != null,
    marchId,
    remainingMs,
    source: matchedEntry ? 'snapshot.marches' : directMarchId != null ? 'startmarch-response' : 'none',
    rawKeys: matchedEntry ? Object.keys(matchedEntry) : [],
    marchCount: Object.keys(marches).length,
  };
}

/**
 * 评估本次行军是否满足加速条件：
 * 1. 每次新的行军最多尝试加速一次；
 * 2. 必须取得有效 marchId 与剩余时间（否则失败关闭，不盲目消耗道具）；
 * 3. 剩余时间 <= 10 秒时不加速。
 */
export function evaluateAcceleration({ record, marchInfo, enabled = true }) {
  if (!enabled) {
    return { shouldAccelerate: false, reason: 'acceleration-disabled' };
  }
  if (record?.accelerationAttempted || record?.accelerationIntentAt) {
    return { shouldAccelerate: false, reason: 'already-attempted-for-current-march' };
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
    reason: 'eligible',
  };
}

/**
 * 计算行军等待截止时间戳：
 * - 加速成功且确认加速时间时，从 acceleratedAt 起等待 60s（仍须由真实坐标核验到达）；
 * - 否则从 marchStartedAt 起等待 120s。
 */
export function computeMarchCheckDeadlineMs(record) {
  if (record?.marchWaitMs === 0) return Number(record.marchStartedAt) || 0;
  if (record?.accelerationSucceeded && record?.acceleratedAt) {
    return Number(record.acceleratedAt) + ACCELERATED_MARCH_CHECK_MS;
  }
  const waitMs = record?.marchWaitMs ?? MIN_MARCH_MS;
  return (Number(record?.marchStartedAt) || 0) + waitMs;
}

/**
 * 执行受控单次行军加速：
 * - 先持久化 accelerationIntentAt 与 accelerationAttempted（超时/结果不明绝不重发）；
 * - 响应后核对剩余时间变化：若明确可读且未缩短，保守回退至 120s（不重发）；
 * - 确认缩短（或刷新后行军已消失/不可读但请求成功）则按 60s 安排首次到达核验。
 */
export async function tryAccelerateMarch({
  session,
  record,
  save,
  now = Date.now,
  diagnostic = null,
  startMarchResponse = null,
  enableAcceleration = true,
}) {
  const beforeInfo = inspectOwnMarch(session.snapshot, session.roleCodeId, startMarchResponse, now());
  const decision = evaluateAcceleration({ record, marchInfo: beforeInfo, enabled: enableAcceleration });

  diagnostic?.record('march.acceleration.check', {
    battlefieldId: session.battlefieldId,
    roleCodeId: session.roleCodeId,
    legionID: session.role?.legionID ?? null,
    target: record.target,
    marchInfo: beforeInfo,
    decision,
  });

  if (!decision.shouldAccelerate) {
    save({
      marchId: beforeInfo.marchId ?? record.marchId ?? null,
      marchWaitMs: record.accelerationSucceeded ? ACCELERATED_MARCH_CHECK_MS : MIN_MARCH_MS,
    });
    return { accelerated: false, waitMs: MIN_MARCH_MS, reason: decision.reason, beforeInfo };
  }

  save({
    state: 'accelerating',
    marchId: decision.marchId,
    accelerationIntentAt: now(),
    accelerationAttempted: true,
    accelerationSucceeded: false,
    marchRemainingBeforeMs: decision.remainingMs,
    marchWaitMs: MIN_MARCH_MS,
  });

  diagnostic?.record('march.acceleration.request', {
    battlefieldId: session.battlefieldId,
    roleCodeId: session.roleCodeId,
    legionID: session.role?.legionID ?? null,
    target: record.target,
    marchId: decision.marchId,
    remainingBeforeMs: decision.remainingMs,
  });

  try {
    const response = await session.send('war_speedup', { marchId: decision.marchId });
    const acceleratedAt = now();
    await session.refresh().catch(() => null);
    const afterInfo = inspectOwnMarch(session.snapshot, session.roleCodeId, response, now());

    // 若加速前后剩余时间均明确可读，但剩余时间未缩短，保守回退 120s 等待，不重发加速
    const timeClearlyUnchanged = beforeInfo.remainingMs != null
      && afterInfo.remainingMs != null
      && afterInfo.remainingMs >= beforeInfo.remainingMs;

    const succeeded = !timeClearlyUnchanged;
    const waitMs = succeeded ? ACCELERATED_MARCH_CHECK_MS : MIN_MARCH_MS;
    const effectConfirmed = beforeInfo.remainingMs != null
      && afterInfo.remainingMs != null
      && afterInfo.remainingMs < beforeInfo.remainingMs;

    save({
      state: 'waiting_arrival',
      accelerationSucceeded: succeeded,
      accelerationEffectConfirmed: effectConfirmed,
      acceleratedAt: succeeded ? acceleratedAt : null,
      marchRemainingAfterMs: afterInfo.remainingMs,
      marchWaitMs: waitMs,
      ...(timeClearlyUnchanged ? { accelerationError: '加速回包成功但剩余时间未缩短，保守回退120秒检查' } : {}),
    });

    diagnostic?.record('march.acceleration.response', {
      battlefieldId: session.battlefieldId,
      roleCodeId: session.roleCodeId,
      legionID: session.role?.legionID ?? null,
      target: record.target,
      marchId: decision.marchId,
      succeeded,
      effectConfirmed,
      timeClearlyUnchanged,
      remainingBeforeMs: decision.remainingMs,
      remainingAfterMs: afterInfo.remainingMs,
      waitMs,
      responseKeys: Object.keys(response || {}),
    });

    return {
      accelerated: succeeded,
      effectConfirmed,
      waitMs,
      reason: timeClearlyUnchanged ? 'acceleration-time-unchanged' : 'accelerated',
      beforeInfo,
      afterInfo,
    };
  } catch (error) {
    save({
      state: 'waiting_arrival',
      accelerationSucceeded: false,
      accelerationEffectConfirmed: false,
      accelerationError: error?.message || String(error),
      marchWaitMs: MIN_MARCH_MS,
    });
    diagnostic?.record('march.acceleration.response', {
      battlefieldId: session.battlefieldId,
      roleCodeId: session.roleCodeId,
      legionID: session.role?.legionID ?? null,
      target: record.target,
      marchId: decision.marchId,
      succeeded: false,
      effectConfirmed: false,
      code: error?.code ?? null,
      serverRejected: Boolean(error?.serverRejected),
      message: error?.message || String(error),
    });
    return {
      accelerated: false,
      effectConfirmed: false,
      waitMs: MIN_MARCH_MS,
      reason: error?.serverRejected ? 'acceleration-rejected' : 'acceleration-unknown',
      error,
      beforeInfo,
    };
  }
}
