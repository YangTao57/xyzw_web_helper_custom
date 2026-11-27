import {
  ACCELERATED_MARCH_CHECK_MS,
  ACCELERATION_RETRY_GAP_MS,
  MAX_MARCH_BUILDING_HOPS,
  MIN_ACCELERATE_REMAINING_MS,
  MIN_ACCELERATION_NET_REDUCTION_MS,
  MIN_MARCH_MS,
  pick,
} from './model.js';

// SALT_TEST_V3_20261127
// 实操日志 server-monitor-main-1794658322542.json 已证实加速命令：
// cmd = "war_speedup", params = { battlefieldId, marchId }
// V3 严格核验：扣除自然时间流逝后确认净缩减 >= 3000ms 才判加速成功；无法读取或未明显缩短一律保守回退；
// 1 跳行军最多加速 1 次，2 跳行军最多连续加速 2 次（两次间隔 3 秒）。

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

export function resolveMaxAccelerationAttempts(record) {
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
export function inspectOwnMarch(snapshot, roleCodeId, startMarchResponse = null, nowMs = Date.now()) {
  const selfId = String(roleCodeId);
  const directObj = pick(startMarchResponse, 'march') || startMarchResponse;
  const directMarchId = numeric(
    pick(startMarchResponse, 'marchId')
    ?? pick(startMarchResponse, 'march')?.id
    ?? pick(startMarchResponse, 'march')?.marchId,
  );
  const directEndTimeMs = extractEndTimeMs(directObj, nowMs);
  const directRemainingMs = normalizeRemainingMs(directObj, nowMs);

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
  const endTimeMs = extractEndTimeMs(matchedEntry, nowMs) ?? directEndTimeMs;
  const remainingMs = normalizeRemainingMs(matchedEntry, nowMs) ?? directRemainingMs;

  return {
    found: marchId != null,
    marchId,
    remainingMs,
    endTimeMs,
    source: matchedEntry ? 'snapshot.marches' : directMarchId != null ? 'startmarch-response' : 'none',
    rawKeys: matchedEntry ? Object.keys(matchedEntry) : [],
    marchCount: Object.keys(marches).length,
  };
}

/**
 * 评估本次行军是否满足加速条件：
 * 1. 1 跳行军最多尝试加速 1 次，2 跳行军最多尝试加速 2 次；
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
  if (usedAttempts >= allowedMax) {
    return { shouldAccelerate: false, reason: 'already-attempted-for-current-march', usedAttempts, allowedMax };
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
 * - 确认加速有效时：若加速后真实剩余时间 > 60s（如跨2跳仅加速1次），按真实剩余时间等待；否则按 acceleratedAt + 60s；
 * - 未加速或加速无法确认时：按保守等待时间（1跳 120s / 2跳 240s，且不小于已知真实剩余时间）。
 */
export function computeMarchCheckDeadlineMs(record) {
  if (record?.marchWaitMs === 0) return Number(record.marchStartedAt) || 0;
  if (record?.accelerationSucceeded && record?.acceleratedAt) {
    const afterMs = Number(record.marchRemainingAfterMs);
    const waitAfterAcc = Number.isFinite(afterMs) && afterMs > ACCELERATED_MARCH_CHECK_MS
      ? afterMs
      : ACCELERATED_MARCH_CHECK_MS;
    return Number(record.acceleratedAt) + waitAfterAcc;
  }
  const waitMs = record?.marchWaitMs ?? computeConservativeWaitMs(record, record?.marchRemainingBeforeMs ?? null);
  return (Number(record?.marchStartedAt) || 0) + waitMs;
}

/**
 * 执行受控行军加速：
 * - 1 跳最多加速 1 次；2 跳最多连续加速 2 次（两次间隔 3000ms）；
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
  const conservativeWaitMs = computeConservativeWaitMs(record);
  let lastBeforeInfo = null;
  let lastAfterInfo = null;
  let confirmedCount = Number(record?.accelerationConfirmedCount) || 0;
  let currentStartResp = startMarchResponse;

  for (let loop = 0; loop < maxAttempts; loop++) {
    const beforeAt = now();
    const beforeInfo = inspectOwnMarch(session.snapshot, session.roleCodeId, currentStartResp, beforeAt);
    currentStartResp = null;
    lastBeforeInfo = beforeInfo;
    const decision = evaluateAcceleration({ record, marchInfo: beforeInfo, enabled: enableAcceleration, maxAttempts });

    diagnostic?.record('march.acceleration.check', {
      battlefieldId: session.battlefieldId,
      roleCodeId: session.roleCodeId,
      legionID: session.role?.legionID ?? null,
      target: record.target,
      marchInfo: beforeInfo,
      decision,
      maxAttempts,
    });

    if (!decision.shouldAccelerate) {
      if (loop === 0) {
        const fallbackWait = record.accelerationSucceeded
          ? ACCELERATED_MARCH_CHECK_MS
          : computeConservativeWaitMs(record, beforeInfo.remainingMs);
        save({
          marchId: beforeInfo.marchId ?? record.marchId ?? null,
          marchRemainingBeforeMs: beforeInfo.remainingMs ?? record.marchRemainingBeforeMs ?? null,
          marchWaitMs: fallbackWait,
        });
        return { accelerated: Boolean(record.accelerationSucceeded), effectConfirmed: Boolean(record.accelerationEffectConfirmed), waitMs: fallbackWait, reason: decision.reason, beforeInfo };
      }
      break;
    }

    const nextAttempts = decision.attemptIndex;
    save({
      state: 'accelerating',
      marchId: decision.marchId,
      accelerationIntentAt: now(),
      accelerationAttempts: nextAttempts,
      accelerationMaxAttempts: maxAttempts,
      accelerationAttempted: nextAttempts >= maxAttempts,
      accelerationSucceeded: confirmedCount > 0,
      marchRemainingBeforeMs: record.marchRemainingBeforeMs ?? decision.remainingMs,
      marchWaitMs: computeConservativeWaitMs(record, decision.remainingMs),
    });

    diagnostic?.record('march.acceleration.request', {
      battlefieldId: session.battlefieldId,
      roleCodeId: session.roleCodeId,
      legionID: session.role?.legionID ?? null,
      target: record.target,
      marchId: decision.marchId,
      attempt: nextAttempts,
      maxAttempts,
      remainingBeforeMs: decision.remainingMs,
    });

    try {
      const response = await session.send('war_speedup', { marchId: decision.marchId });
      const acceleratedAt = now();
      await session.refresh().catch(() => null);
      const afterAt = now();
      const afterInfo = inspectOwnMarch(session.snapshot, session.roleCodeId, response, afterAt);
      lastAfterInfo = afterInfo;

      const elapsedMs = Math.max(0, afterAt - beforeAt);
      const netReductionMs = computeAccelerationNetReductionMs(beforeInfo, afterInfo, elapsedMs);
      const effectConfirmed = netReductionMs != null && netReductionMs >= MIN_ACCELERATION_NET_REDUCTION_MS;

      if (!effectConfirmed) {
        const failReason = afterInfo.remainingMs == null
          ? 'acceleration-effect-unverifiable'
          : 'acceleration-time-unchanged';
        const fallbackWait = confirmedCount > 0
          ? (afterInfo.remainingMs != null && afterInfo.remainingMs > ACCELERATED_MARCH_CHECK_MS ? afterInfo.remainingMs : ACCELERATED_MARCH_CHECK_MS)
          : computeConservativeWaitMs(record, afterInfo.remainingMs ?? beforeInfo.remainingMs);
        save({
          state: 'waiting_arrival',
          accelerationAttempted: true,
          accelerationSucceeded: confirmedCount > 0,
          accelerationEffectConfirmed: confirmedCount > 0,
          marchRemainingAfterMs: afterInfo.remainingMs,
          marchWaitMs: fallbackWait,
          accelerationError: afterInfo.remainingMs == null
            ? '加速回包成功但无法读取加速后剩余时间，保守回退等待'
            : `加速后净缩减不足（净缩减 ${Math.round(netReductionMs ?? 0)}ms，已扣除自然耗时 ${elapsedMs}ms），保守回退等待`,
        });
        diagnostic?.record('march.acceleration.response', {
          battlefieldId: session.battlefieldId,
          roleCodeId: session.roleCodeId,
          legionID: session.role?.legionID ?? null,
          target: record.target,
          marchId: decision.marchId,
          attempt: nextAttempts,
          maxAttempts,
          succeeded: confirmedCount > 0,
          effectConfirmed: false,
          netReductionMs,
          elapsedMs,
          remainingBeforeMs: decision.remainingMs,
          remainingAfterMs: afterInfo.remainingMs,
          waitMs: fallbackWait,
          responseKeys: Object.keys(response || {}),
        });
        return {
          accelerated: confirmedCount > 0,
          effectConfirmed: confirmedCount > 0,
          waitMs: fallbackWait,
          reason: failReason,
          beforeInfo,
          afterInfo,
          netReductionMs,
        };
      }

      confirmedCount++;
      const waitMs = afterInfo.remainingMs != null && afterInfo.remainingMs > ACCELERATED_MARCH_CHECK_MS
        ? afterInfo.remainingMs
        : ACCELERATED_MARCH_CHECK_MS;

      save({
        state: 'waiting_arrival',
        accelerationSucceeded: true,
        accelerationEffectConfirmed: true,
        accelerationConfirmedCount: confirmedCount,
        acceleratedAt,
        marchRemainingAfterMs: afterInfo.remainingMs,
        marchWaitMs: waitMs,
        accelerationError: null,
      });

      diagnostic?.record('march.acceleration.response', {
        battlefieldId: session.battlefieldId,
        roleCodeId: session.roleCodeId,
        legionID: session.role?.legionID ?? null,
        target: record.target,
        marchId: decision.marchId,
        attempt: nextAttempts,
        maxAttempts,
        succeeded: true,
        effectConfirmed: true,
        netReductionMs,
        elapsedMs,
        remainingBeforeMs: decision.remainingMs,
        remainingAfterMs: afterInfo.remainingMs,
        waitMs,
        responseKeys: Object.keys(response || {}),
      });

      // 若允许第 2 次加速（跨 2 跳）且当前仍未到 <=10s 阈值，等待 3 秒后刷新再尝试第 2 次
      if (nextAttempts < maxAttempts && afterInfo.remainingMs > MIN_ACCELERATE_REMAINING_MS) {
        if (sleep) await sleep(ACCELERATION_RETRY_GAP_MS, signal);
        await session.refresh().catch(() => null);
        continue;
      }
      break;
    } catch (error) {
      const fallbackWait = confirmedCount > 0
        ? ACCELERATED_MARCH_CHECK_MS
        : computeConservativeWaitMs(record, beforeInfo.remainingMs);
      save({
        state: 'waiting_arrival',
        accelerationAttempted: true,
        accelerationSucceeded: confirmedCount > 0,
        accelerationEffectConfirmed: confirmedCount > 0,
        accelerationError: error?.message || String(error),
        marchWaitMs: fallbackWait,
      });
      diagnostic?.record('march.acceleration.response', {
        battlefieldId: session.battlefieldId,
        roleCodeId: session.roleCodeId,
        legionID: session.role?.legionID ?? null,
        target: record.target,
        marchId: decision.marchId,
        attempt: nextAttempts,
        maxAttempts,
        succeeded: confirmedCount > 0,
        effectConfirmed: false,
        code: error?.code ?? null,
        serverRejected: Boolean(error?.serverRejected),
        message: error?.message || String(error),
      });
      return {
        accelerated: confirmedCount > 0,
        effectConfirmed: confirmedCount > 0,
        waitMs: fallbackWait,
        reason: error?.serverRejected ? 'acceleration-rejected' : 'acceleration-unknown',
        error,
        beforeInfo,
      };
    }
  }

  return {
    accelerated: confirmedCount > 0,
    effectConfirmed: confirmedCount > 0,
    confirmedCount,
    waitMs: record.marchWaitMs ?? conservativeWaitMs,
    reason: confirmedCount > 0 ? 'accelerated' : 'not-accelerated',
    beforeInfo: lastBeforeInfo,
    afterInfo: lastAfterInfo,
  };
}
