import {
  ACCELERATED_MARCH_CHECK_MS,
  MIN_ACCELERATE_REMAINING_MS,
  MIN_MARCH_MS,
  pick,
} from './model.js';

// SALT_TEST_V1_20261126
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
  // 1. 直接剩余时长字段（秒或毫秒）
  for (const key of ['remainMs', 'leftMs', 'remainingMs']) {
    const val = numeric(entry[key]);
    if (val != null && val >= 0) return val;
  }
  for (const key of ['remainTime', 'leftTime', 'remainingSec', 'remainSec']) {
    const val = numeric(entry[key]);
    if (val != null && val >= 0) return val > 10000 ? val : val * 1000;
  }
  // 2. 到达时间戳字段（秒级或毫秒级 Unix 时间戳）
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
 * 执行受控单次行军加速：
 * - 先持久化 accelerationIntentAt 与 accelerationAttempted（超时/结果不明绝不重发）；
 * - 成功后将首次到达检查等待调整为 60s（仍以真实坐标与 idle 状态为唯一到达依据）；
 * - 不加速或加速失败则保持 120s 检查等待。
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

  // 发送前先持久化加速意图与已尝试标记，超时/断连绝不重复消耗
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
    await session.refresh().catch(() => null);
    const afterInfo = inspectOwnMarch(session.snapshot, session.roleCodeId, response, now());
    save({
      state: 'waiting_arrival',
      accelerationSucceeded: true,
      acceleratedAt: now(),
      marchRemainingAfterMs: afterInfo.remainingMs,
      marchWaitMs: ACCELERATED_MARCH_CHECK_MS,
    });
    diagnostic?.record('march.acceleration.response', {
      battlefieldId: session.battlefieldId,
      roleCodeId: session.roleCodeId,
      legionID: session.role?.legionID ?? null,
      target: record.target,
      marchId: decision.marchId,
      succeeded: true,
      remainingBeforeMs: decision.remainingMs,
      remainingAfterMs: afterInfo.remainingMs,
      responseKeys: Object.keys(response || {}),
    });
    return {
      accelerated: true,
      waitMs: ACCELERATED_MARCH_CHECK_MS,
      reason: 'accelerated',
      beforeInfo,
      afterInfo,
    };
  } catch (error) {
    // 加速失败或超时：保留 accelerationAttempted=true 不盲目重试，回退到 120s 到达检查
    save({
      state: 'waiting_arrival',
      accelerationSucceeded: false,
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
      code: error?.code ?? null,
      serverRejected: Boolean(error?.serverRejected),
      message: error?.message || String(error),
    });
    return {
      accelerated: false,
      waitMs: MIN_MARCH_MS,
      reason: error?.serverRejected ? 'acceleration-rejected' : 'acceleration-unknown',
      error,
      beforeInfo,
    };
  }
}
