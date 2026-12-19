import { openDB } from 'idb';
import {
  TEAM,
  NAVIGATION_VERSION,
  pick,
  normalizePosition,
  positionValid,
  samePosition,
  arrived,
  neighbors,
  navigationMap,
  navigationPlan,
  targetLegal,
  originEvidence,
  counters,
} from '../saltField/model.js';

// SALT_TEST_V8_20261207
export {
  TEAM,
  NAVIGATION_VERSION,
  pick,
  normalizePosition,
  positionValid,
  samePosition,
  arrived,
  neighbors,
  navigationMap,
  navigationPlan,
  targetLegal,
  originEvidence,
  counters,
};

export const SALT_TEST_STORAGE_KEY = 'xyzw_salt_test_v1';
export const SALT_TEST_STATE_DB_NAME = 'xyzw-salt-test-state-v1';
export const MIN_MARCH_MS = 120000;
export const DEFAULT_SALT_TEST_MAX_TARGETS = 15;
// P3 已经发出的行军没有时段标记。继续使用其旧规则核验，避免升级后追加扣费。
export const ACCELERATED_MARCH_CHECK_MS = 60000;
export const SALT_TEST_PHASES = Object.freeze({
  early: Object.freeze({ maxAccelerations: 2, minCheckMs: 45000 }),
  late: Object.freeze({ maxAccelerations: 1, minCheckMs: 55000 }),
});

export function saltTestPhaseAt(at) {
  const beijing = new Date(at + 8 * 3600000);
  const minutes = beijing.getUTCHours() * 60 + beijing.getUTCMinutes();
  return minutes < 20 * 60 + 10 ? 'early' : 'late';
}
export const MIN_ACCELERATE_REMAINING_MS = 10000;
export const MIN_ACCELERATION_NET_REDUCTION_MS = 3000;
export const ACCELERATION_RETRY_GAP_MS = 3000;
export const MAX_MARCH_BUILDING_HOPS = 2;
export const MIN_RULE_ATTACK_INTERVAL_MS = 5000;
export const ATTACK_INTERVAL_MS = 6000;
export const MAX_ATTEMPTS = 3;
export const MAX_HISTORY_IN_LOCAL_STORAGE = 50;

export const SALT_TEST_BUILDING_SCORES = Object.freeze({
  // 导航使用的类型权重。服务器地图分值来自各据点的 point 字段。
  6: 120,
  5: 100,
  3: 80,
  2: 50,
  1: 30,
});
export const SALT_TEST_LEGAL_TYPES = Object.freeze([1, 2, 3, 5, 6]);
export const SALT_TEST_TRAVERSABLE_FRIENDLY_TYPES = Object.freeze([1, 2, 3, 4, 5, 6]);

export const SALT_TEST_LABELS = {
  pending: '待准备',
  preparing: '布阵中',
  targeting: '选址中',
  submitting: '提交行军中',
  marching: '行军中',
  accelerating: '加速行军中',
  waiting_arrival: '等待到达',
  ready: '待攻击',
  attacking: '连续攻击中',
  attack_unknown: '攻击结果待核验',
  teammate_pending: '等待队友结算超时',
  teammate_frozen: '同点队友待核验，本人暂停',
  idle_pending: '等待本人空闲',
  occupation_pending: '占领待确认',
  occupied: '已占领',
  no_target: '无可用目标',
  round_limit: '已达攻击轮数上限',
  ended: '战场已结束',
  dead: '角色已死亡（已停止）',
  blocked: '目标受阻',
  failed: '失败',
  stopped: '已停止',
};

// Keep the durable occupied state for target recovery. Only this run's personal
// evidence can complete a participant; capture credits are group bookkeeping.
export function saltTestPendingKind(row) {
  if (row.pendingAttack) return '攻击';
  if (row.capturePending) return '占领';
  if (row.frozenTarget) return '据点冻结';
  if (row.pendingAcceleration) return '加速';
  if (row.legacyMarchUnverified || (row.marchIntentAt != null && !row.marchAccepted)) return '行军';
  return null;
}

function finalPending(row) {
  // Accepted actions routinely have a pending intent while the runner is still polling.
  if (row.batchFinished || ['ended', 'failed', 'dead', 'stopped', 'blocked', 'no_target', 'round_limit',
    'attack_unknown', 'occupation_pending', 'idle_pending', 'teammate_pending', 'teammate_frozen'].includes(row.state)
    || (row.state === 'occupied' && row.batchFinished !== false)) return saltTestPendingKind(row);
  return null;
}

export function saltTestRowLabel(row) {
  const pending = finalPending(row);
  const title = SALT_TEST_LABELS[row.state] || row.state;
  if (pending && !(row.state === 'attack_unknown' && pending === '攻击')) {
    return title + '，本人' + pending + '仍待核验';
  }
  if (row.state !== 'occupied') return title;
  if (row.batchFinished === false) return '核对本团占领进度';
  if (row.batchHitCount > 0) return '本人已参战，本团已占领';
  if (row.batchRecoveredHits > 0) return '已核销旧攻击，本批无新增个人命中';
  if (row.batchRequestCount > 0) return '已发攻，本批无个人命中证据';
  return row.batchHitCount === 0 ? '仅观察本团占领，本批零攻击' : '本团已占领，缺少本批个人结算证据';
}

export function saltTestResult(row) {
  const progress = row.batchOccupiedCount || 0;
  const total = row.occupiedTargets?.length || 0;
  const hasHit = row.batchHitCount > 0;
  const hasProgress = row.batchHitCount == null ? progress > 0 : hasHit;
  const label = saltTestRowLabel(row);
  const pending = finalPending(row);
  const reason = pending ? [label, row.error || row.finishReason].filter(Boolean).join('，')
    : row.state === 'occupied' ? label : row.error || row.finishReason || label;
  let status;
  switch (row.state) {
    case 'occupied': status = row.batchFinished === false ? 'running' : hasHit ? 'completed' : 'warning'; break;
    case 'stopped': status = 'stopped'; break;
    case 'no_target':
    case 'ended': status = hasHit ? 'completed' : 'skipped'; break;
    case 'teammate_frozen':
    case 'teammate_pending':
    case 'idle_pending':
    case 'attack_unknown':
    case 'occupation_pending':
    case 'round_limit': status = hasProgress ? 'partial' : 'warning'; break;
    case 'dead':
    case 'blocked':
    case 'failed': status = hasProgress ? 'partial' : 'failed'; break;
    default: status = 'running';
  }
  if (pending && status !== 'stopped') status = hasHit ? 'partial' : 'warning';
  const needsReview = Boolean(pending) || ['attack_unknown', 'occupation_pending'].includes(row.state);
  return { tokenId: row.tokenId, status, verificationRequired: needsReview,
    verificationDetails: needsReview && reason ? [reason] : [],
    details: [
      row.batchHitCount != null && `本批发攻 ${row.batchRequestCount || 0} 次，个人命中 ${row.batchHitCount} 次，轮换 ${row.batchYieldCount || 0} 次`,
      row.batchHitTargetCount != null && `本人命中 ${row.batchHitTargetCount} 个点，纯观察 ${row.batchObserveOnlyCount} 个点，已处理 ${row.batchHandledCount} 个点`,
      row.batchRecoveredHits > 0 && `另核销旧攻击 ${row.batchRecoveredHits} 次`,
      `本批新增占领 ${progress}，账号累计 ${total}`, reason,
      row.state === 'occupied' && (row.error || row.finishReason),
    ].filter(Boolean),
    exceptions: ['partial', 'failed', 'warning'].includes(status) && reason ? [reason] : [] };
}

const integer = value => {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^-?\d+$/.test(value))) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) ? result : null;
};

export const idOfPosition = p => {
  const pos = normalizePosition(p);
  return pos ? `${pos.x}_${pos.y}` : null;
};

export function parseBuildingId(id) {
  if (typeof id !== 'string' || !/^-?\d+_-?\d+$/.test(id)) return null;
  const [x, y] = id.split('_').map(integer);
  return x == null || y == null ? null : { x, y };
}

export function buildingScoreOfType(type) {
  const t = integer(type);
  return t != null && Object.prototype.hasOwnProperty.call(SALT_TEST_BUILDING_SCORES, t)
    ? SALT_TEST_BUILDING_SCORES[t]
    : 0;
}

/**
 * 盐场测试独立目标合法性判定：支持类型 6、5、3、2、1。
 * 与原 saltField/model.js 的 targetLegal 完全隔离。
 */
export function saltTestTargetLegal(building, legionId) {
  const owner = integer(building?.belongsLegionId);
  const legion = integer(legionId);
  const type = integer(building?.type);
  return Boolean(
    building?.liveConfirmed === true
    && SALT_TEST_LEGAL_TYPES.includes(type)
    && owner != null
    && legion != null
    && legion > 0
    && owner !== legion,
  );
}

/**
 * 评估某个 30 分跳板据点占领后，沿道路直达（1 跳）可解锁的未占领高分据点潜力。
 */
function evaluateSteppingStonePotential(buildingId, legionId, map) {
  const start = parseBuildingId(buildingId);
  if (!start) return { lookaheadBestScore: 0, lookaheadHighCount: 0 };
  const queue = [start];
  const seen = new Set([buildingId]);
  let lookaheadBestScore = 0;
  let lookaheadHighCount = 0;

  for (let i = 0; i < queue.length; i++) {
    for (const next of neighbors(queue[i])) {
      const nid = `${next.x}_${next.y}`;
      if (seen.has(nid)) continue;
      seen.add(nid);
      const tile = map[nid];
      if (!tile) continue;
      if (tile.transitRoad) {
        queue.push(next);
        continue;
      }
      if (saltTestTargetLegal(tile, legionId)) {
        const sc = buildingScoreOfType(tile.type);
        if (sc >= 50) {
          lookaheadHighCount++;
          if (sc > lookaheadBestScore) lookaheadBestScore = sc;
        }
      }
    }
  }
  return { lookaheadBestScore, lookaheadHighCount };
}

// Lower keys sort first. Coordinates only stabilize presentation. Server point is metadata.
export function targetPriorityKey(target) {
  // 后半场只比较归属、跳数和实际道路长度。同级候选仍按同团分配人数均衡。
  if (target.selectionPhase === 'late') {
    const neutral = target.belongsLegionId === -1 || target.belongsLegionId === 0;
    return [neutral ? 0 : 1, target.buildingHops, target.distance];
  }
  return [-target.score, target.buildingHops, -target.lookaheadBestScore,
    -target.lookaheadHighCount, target.distance, target.belongsLegionId === -1 ? 0 : 1];
}

export function compareTargetPriority(a, b) {
  const left = targetPriorityKey(a), right = targetPriorityKey(b);
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

export function shuffled(values, random) {
  const list = [...values];
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

export function chooseBalanced(candidates, count, random) {
  if (!candidates.length) return null;
  const best = candidates.filter(candidate => !compareTargetPriority(candidate, candidates[0]));
  const load = Math.min(...best.map(target => count(target.buildingId)));
  const ties = best.filter(target => count(target.buildingId) === load);
  return shuffled(ties, random)[0];
}

export function firstMarchStarted(record) {
  return Boolean(record.initialTargetAssignment?.dispatchedAt != null || record.marchIntentAt != null
    || record.marchAccepted || record.marchStartedAt != null || record.marchId != null
    || record.pendingAttack || record.frozenTarget || record.capturePending || record.attackRound > 0
    || record.lastAttackRequestAt > 0 || record.lastAttackAcceptedAt > 0 || record.lastAttackSettledAt > 0
    || record.accelerationIntentAt != null || record.accelerationAttempts > 0 || record.pendingAcceleration || record.attackHistory?.length || record.occupiedTargets?.length
    || ['occupied', 'round_limit'].includes(record.state) || (record.target && ['submitting', 'marching',
      'accelerating', 'waiting_arrival', 'ready', 'attacking', 'attack_unknown', 'occupation_pending'].includes(record.state)));
}

/**
 * 盐场测试独立导航规划：
 * 1. 允许己方大本营（type=4）与己方已占领据点（type=1/2/3/5/6）作为中转通行；
 * 2. 限制最多跨 maxHops 跳（默认 2 跳），尽量只跨 1 跳，不规划 3 跳及以上长途目标；
 * 3. 前段依次比较类型 6、5、3、2、1 和跳数。类型 1 再比较前瞻权重和数量。
 * 4. 后段先中立再敌方，只按跳数和道路距离就近选择。协调器随后核验驻守。
 */
export function saltTestNavigationPlan(role, buildings, excluded = [], metadata = {}, options = {}) {
  const start = normalizePosition(role?.position);
  const legionId = integer(role?.legionID);
  if (!start || !(legionId > 0)) throw new Error('角色坐标或军团 ID 未确认');
  const maxHops = Math.max(1, integer(options.maxHops) ?? MAX_MARCH_BUILDING_HOPS);
  const map = navigationMap(role, buildings, metadata);
  const startId = `${start.x}_${start.y}`;
  const denied = new Set(excluded);

  // 使用按 (hops, distance) 优先的队列，确保每个节点记录最少跨跳数与最短道路步数
  const bestState = new Map([[startId, { hops: 0, distance: 0 }]]);
  const queue = [{ ...start, id: startId, hops: 0, distance: 0, path: [startId] }];
  const candidateMap = new Map();

  while (queue.length > 0) {
    let bestIdx = 0;
    for (let i = 1; i < queue.length; i++) {
      if (
        queue[i].hops < queue[bestIdx].hops
        || (queue[i].hops === queue[bestIdx].hops && queue[i].distance < queue[bestIdx].distance)
      ) {
        bestIdx = i;
      }
    }
    const cur = queue.splice(bestIdx, 1)[0];
    const recorded = bestState.get(cur.id);
    if (recorded && (cur.hops > recorded.hops || (cur.hops === recorded.hops && cur.distance > recorded.distance))) {
      continue;
    }

    for (const next of neighbors(cur)) {
      const nid = `${next.x}_${next.y}`;
      const tile = map[nid];
      if (!tile) continue;

      const nextDist = cur.distance + 1;
      const nextPath = [...cur.path, nid];

      if (tile.transitRoad) {
        const prev = bestState.get(nid);
        if (!prev || cur.hops < prev.hops || (cur.hops === prev.hops && nextDist < prev.distance)) {
          bestState.set(nid, { hops: cur.hops, distance: nextDist });
          queue.push({ ...next, id: nid, hops: cur.hops, distance: nextDist, path: nextPath });
        }
        continue;
      }

      const nextHops = cur.hops + 1;
      if (nextHops > maxHops) continue;

      const legal = !denied.has(nid) && saltTestTargetLegal(tile, legionId);
      if (legal) {
        const existing = candidateMap.get(nid);
        if (
          !existing
          || nextHops < existing.buildingHops
          || (nextHops === existing.buildingHops && nextDist < existing.distance)
        ) {
          const score = buildingScoreOfType(tile.type);
          const potential = options.selectionPhase !== 'late' && tile.type === 1
            ? evaluateSteppingStonePotential(nid, legionId, map)
            : { lookaheadBestScore: 0, lookaheadHighCount: 0 };
          candidateMap.set(nid, {
            ...next,
            id: nid,
            buildingId: nid,
            distance: nextDist,
            buildingHops: nextHops,
            selectionPhase: options.selectionPhase ?? 'early',
            path: nextPath,
            type: tile.type,
            score, // 据点类型优先级
            mapPoints: integer(buildings[nid]?.point),
            lookaheadBestScore: potential.lookaheadBestScore,
            lookaheadHighCount: potential.lookaheadHighCount,
            source: tile.source,
            belongsLegionId: tile.belongsLegionId,
            routeSource: nextPath.some(cell => map[cell]?.source === 'static-only') ? 'static-roads' : 'live',
            reachability: 'pending-server',
          });
        }
      }

      const isFriendlyTraversable = Boolean(
        tile.liveConfirmed
        && SALT_TEST_TRAVERSABLE_FRIENDLY_TYPES.includes(tile.type)
        && tile.belongsLegionId === legionId,
      );
      if (isFriendlyTraversable && nextHops < maxHops) {
        const prev = bestState.get(nid);
        if (!prev || nextHops < prev.hops || (nextHops === prev.hops && nextDist < prev.distance)) {
          bestState.set(nid, { hops: nextHops, distance: nextDist });
          queue.push({ ...next, id: nid, hops: nextHops, distance: nextDist, path: nextPath });
        }
      }
    }
  }

  const candidates = [...candidateMap.values()].sort((a, b) =>
    compareTargetPriority(a, b) || a.x - b.x || a.y - b.y);

  return {
    navigationVersion: NAVIGATION_VERSION,
    start,
    legionID: legionId,
    maxHops,
    origin: originEvidence(role, buildings, metadata),
    mapId: metadata.legionWarMap ?? null,
    staticRoadsEnabled: Object.values(map).some(t => t.source === 'static-only' && t.transitRoad),
    candidates,
    dynamicCount: Object.keys(buildings).length,
    mergedCount: Object.keys(map).length,
  };
}

/**
 * 扩展快照合并：完整保留 buildingData（含 hP/maxHP/belongsLegionId 及任何扩展字段）、
 * roles（完整角色列表用于驻守判定）、marches（行军队列）以及 legions/legionInfo。
 */
const occupancyFields = ['memberV2', 'membersV2', 'battleQueue', 'garrison', 'defenders', 'members'];
const isDictionary = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function mergeBuildingDelta(old, value) {
  const next = { ...old, ...value };
  for (const field of [...occupancyFields, 'marches']) {
    if (!isDictionary(value[field])) continue;
    const members = { ...(isDictionary(old?.[field]) ? old[field] : {}) };
    for (const [id, entry] of Object.entries(value[field])) {
      if (entry === null) delete members[id];
      else members[id] = entry;
    }
    next[field] = members;
  }
  return next;
}

const publicFields = (value, fields) => Object.fromEntries(fields.filter(k => Object.hasOwn(value || {}, k))
  .map(k => [k, value[k]]));

export function publicBattlefieldView(bf) {
  const view = publicFields(bf, ['id', 'version', 'confId', 'state', 'legionWarMap', 'mapName', 'type', 'subType']);
  const project = (map, fields) => Object.fromEntries(Object.entries(map || {}).map(([id, item]) =>
    [id, item == null ? null : publicFields(item, fields)]));
  view.roles = project(bf.roles, ['legionID', 'legionId', 'state', 'position', 'codeIdV2', 'codeId']);
  view.marches = project(bf.marches, ['id', 'marchId', 'codeId', 'roleCodeId', 'from', 'to', 'target', 'endTime']);
  view.buildingData = project(bf.buildingData, ['id', 'type', 'point', 'hP', 'hp', 'maxHP', 'maxHp',
    'belongsLegionId', 'seizeTime', 'protectTime', 'memberV2', 'membersV2', 'members',
    'battleQueue', 'garrison', 'defenders']);
  for (const field of ['legions', 'legionInfo']) view[field] = project(bf[field], ['id', 'strongholdId', 'buildings']);
  view.rolesSnapshotComplete = true;
  // Full frames are immutable observations, independent of subsequent socket deltas.
  return structuredClone(view);
}

export function mergeSaltTestBattlefield(snapshot, delta, { full = false } = {}) {
  if (!delta || typeof delta !== 'object') return;
  for (const field of ['id', 'confId', 'legionWarMap', 'mapName', 'type', 'subType', 'state']) {
    if (Object.prototype.hasOwnProperty.call(delta, field)) snapshot[field] = delta[field];
  }
  for (const field of ['roles', 'buildingData', 'marches']) {
    if (full) snapshot[field] = {};
    if (!delta[field] || typeof delta[field] !== 'object') continue;
    snapshot[field] ||= {};
    for (const [key, value] of Object.entries(delta[field])) {
      if (value === null && field === 'buildingData') snapshot[field][key] = null;
      else if (value === null) delete snapshot[field][key];
      else if (typeof value === 'object' && !Array.isArray(value)) {
        snapshot[field][key] = field === 'buildingData' && !full
          ? mergeBuildingDelta(snapshot[field][key], value)
          : { ...snapshot[field][key], ...value };
      } else {
        snapshot[field][key] = value;
      }
    }
  }
  for (const field of ['legions', 'legionInfo']) {
    if (full) snapshot[field] = {};
    if (delta[field] === null) { snapshot[field] = {}; continue; }
    if (!delta[field] || typeof delta[field] !== 'object') continue;
    snapshot[field] ||= {};
    for (const [key, value] of Object.entries(delta[field])) {
      if (value === null) { delete snapshot[field][key]; continue; }
      if (typeof value !== 'object' || Array.isArray(value)) continue;
      const fields = Object.fromEntries(
        ['id', 'strongholdId', 'buildings']
          .filter(name => Object.prototype.hasOwnProperty.call(value, name))
          .map(name => [name, value[name]]),
      );
      snapshot[field][key] = { ...(snapshot[field][key] || {}), ...fields };
    }
  }
}

/**
 * 读取指定据点的完整实时状态（以服务器返回字段为唯一真值）。
 */
export function readBuildingState(snapshot, buildingId) {
  const raw = snapshot?.buildingData?.[buildingId];
  if (!raw || typeof raw !== 'object') {
    return {
      id: buildingId,
      exists: false,
      type: null,
      hP: null,
      maxHP: null,
      belongsLegionId: null,
      isNeutral: false,
      seizeTime: null,
      protectTime: null,
      memberV2: null,
      battleQueue: null,
      rawKeys: [],
      raw: null,
    };
  }
  const hP = integer(raw.hP ?? raw.hp);
  const maxHP = integer(raw.maxHP ?? raw.maxHp);
  const belongsLegionId = integer(raw.belongsLegionId);
  const type = integer(raw.type);
  return {
    id: buildingId,
    exists: true,
    type,
    hP,
    maxHP,
    belongsLegionId,
    isNeutral: belongsLegionId === -1 || belongsLegionId === 0,
    seizeTime: raw.seizeTime ?? null,
    protectTime: raw.protectTime ?? null,
    memberV2: raw.memberV2 ?? raw.membersV2 ?? null,
    battleQueue: raw.battleQueue ?? null,
    rawKeys: Object.keys(raw),
    raw,
  };
}

function extractEntryLegionId(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return integer(entry.legionID ?? entry.legionId ?? entry.clubId);
}

/**
 * 检查中立据点和后半场敌方备选据点是否有外团驻守。
 * 遵循失败关闭策略：无法可靠识别驻守玩家所属军团或缺少全图角色视图时禁止攻击。
 */
export function inspectBuildingOccupancy(buildingId, selfLegionId, snapshot, options = {}) {
  const selfLegion = integer(selfLegionId);
  const building = readBuildingState(snapshot, buildingId);
  const targetPos = parseBuildingId(buildingId);
  if (!building.exists || !targetPos || selfLegion == null || selfLegion <= 0) {
    return {
      blocked: true,
      reason: 'invalid-building-or-legion',
      buildingId,
      isNeutral: building.isNeutral,
      otherLegions: [],
      occupantCount: 0,
      evidence: { exists: building.exists, selfLegion },
    };
  }

  // 后半场的敌方备选点也必须通过成员表、角色位置和战斗队列核验。
  if (options.requireClearGarrison && !building.isNeutral && !(building.belongsLegionId > 0)) {
    return { blocked: true, buildingId, isNeutral: false, otherLegions: [], occupantCount: 0,
      reason: 'owner-unconfirmed', evidence: { belongsLegionId: building.belongsLegionId } };
  }
  if (!building.isNeutral && !options.requireClearGarrison) {
    return {
      blocked: false,
      reason: 'not-neutral',
      buildingId,
      isNeutral: false,
      otherLegions: [],
      occupantCount: 0,
      evidence: { belongsLegionId: building.belongsLegionId },
    };
  }

  const otherLegions = new Set();
  const inspectedFields = [];
  const opaqueBattles = [];
  let queueCount = 0;
  let unknownField = null;
  const roles = snapshot?.roles || {};
  for (const field of occupancyFields) {
    const value = building.raw[field];
    if (value === null && ['memberV2', 'membersV2', 'battleQueue'].includes(field)) unknownField ||= field;
    if (value == null) continue;
    const list = Array.isArray(value);
    if (!list && !isDictionary(value)) {
      unknownField ||= field;
      continue;
    }
    inspectedFields.push(field);
    const entries = Object.entries(value);
    if (field === 'battleQueue') queueCount = entries.length;
    for (const [key, entry] of entries) {
      // Queue keys identify battles. Never interpret them as role IDs.
      if (field === 'battleQueue' && !list && /^\d+$/.test(key)
        && Number.isSafeInteger(entry) && entry > 0) {
        opaqueBattles.push({ queueId: key, queueTime: entry });
        continue;
      }
      let legion = extractEntryLegionId(entry);
      const listedByRole = !list && ['memberV2', 'membersV2'].includes(field);
      const declaredId = entry?.roleCodeId ?? entry?.codeIdV2 ?? entry?.codeId;
      const memberId = listedByRole ? key : declaredId;
      if (listedByRole && declaredId != null && String(declaredId) !== key) unknownField ||= field;
      const roleLegion = memberId == null ? null : extractEntryLegionId(roles[String(memberId)]);
      if (listedByRole && (!(roleLegion > 0) || entry == null)) unknownField ||= field;
      if (roleLegion > 0 && roleLegion !== selfLegion) otherLegions.add(roleLegion);
      if (legion == null) legion = roleLegion;
      if (!(legion > 0)) {
        unknownField ||= field;
        continue;
      }
      if (legion !== selfLegion) otherLegions.add(legion);
    }
  }
  if (otherLegions.size > 0) {
    return {
      blocked: true,
      reason: 'other-legion-in-building-field',
      buildingId,
      isNeutral: building.isNeutral,
      otherLegions: [...otherLegions],
      occupantCount: otherLegions.size,
      evidence: { inspectedFields, buildingKeys: building.rawKeys },
    };
  }

  // 2. 交叉检查 snapshot.roles 中所有非死亡角色的当前位置与军团归属
  const rolesObj = snapshot?.roles;
  const roleEntries = rolesObj && typeof rolesObj === 'object'
    ? Object.entries(rolesObj).filter(([, r]) => r && typeof r === 'object')
    : [];

  let sameTileCount = 0;
  const combatants = [];
  let unknownRole = null;
  for (const [roleKey, role] of roleEntries) {
    if (role.state === 'over') continue;
    if (!samePosition(role.position, targetPos)) continue;
    sameTileCount++;
    if (role.state === 'combat') combatants.push(roleKey);
    const legion = integer(role.legionID ?? role.legionId);
    if (!(legion > 0)) {
      unknownRole ||= roleKey;
      continue;
    }
    if (legion !== selfLegion) otherLegions.add(legion);
  }

  if (otherLegions.size > 0) {
    return {
      blocked: true,
      reason: 'other-legion-occupant-detected',
      buildingId,
      isNeutral: building.isNeutral,
      otherLegions: [...otherLegions],
      occupantCount: sameTileCount,
      evidence: { roleCount: roleEntries.length, sameTileCount },
    };
  }

  if (unknownField || unknownRole) {
    return { blocked: true, buildingId, isNeutral: building.isNeutral, otherLegions: [], occupantCount: sameTileCount,
      reason: unknownField ? 'building-occupant-legion-unverifiable' : 'role-legion-unverifiable',
      evidence: { field: unknownField, roleKey: unknownRole } };
  }

  const fullRoles = (snapshot.rolesSnapshotComplete === true || options.rolesSnapshotComplete === true)
    && roleEntries.length > 0;
  if (options.requireClearGarrison && !fullRoles) {
    return { blocked: true, buildingId, isNeutral: building.isNeutral, otherLegions: [], occupantCount: sameTileCount,
      reason: 'occupancy-unverifiable-single-role-snapshot', evidence: { roleCount: roleEntries.length } };
  }
  if (queueCount || combatants.length) {
    const [actor] = combatants;
    const members = building.memberV2;
    const previous = options.verifiedBattle;
    const opaqueBattle = opaqueBattles[0];
    const previouslyVerified = previous != null && previous.roleCodeId === actor
      && opaqueBattle && previous.queueId === opaqueBattle.queueId && previous.queueTime === opaqueBattle.queueTime;
    const memberActors = isDictionary(members) && combatants.length > 0
      && combatants.every(id => Object.hasOwn(members, id));
    const leased = queueCount === 1 && opaqueBattles.length === 1 && combatants.length === 1 && memberActors
      && (options.inFlightAttacks?.has(actor) || previouslyVerified);
    // Full membership/position evidence permits waiting for human teammates too.
    // Human teammates remain under observation. The coordinator checks live local permits separately.
    const verified = leased || (fullRoles && memberActors && combatants.length >= queueCount);
    const evidence = { field: 'battleQueue', ...opaqueBattle, queueCount,
      combatants, basis: leased ? 'local-permit' : verified ? 'roster-and-position' : 'unresolved' };
    if (leased) evidence.roleCodeId = actor;
    return { blocked: true, waitForTeammate: Boolean(verified), buildingId, isNeutral: building.isNeutral,
      reason: verified ? 'teammate-in-combat' : 'building-occupant-legion-unverifiable',
      otherLegions: [], occupantCount: sameTileCount, evidence };
  }

  // 3. 若快照中完全缺少其他角色视图（仅含自己且无据点驻守字段），按失败关闭策略阻止盲攻
  const hasMemberList = inspectedFields.some(field => field !== 'battleQueue');
  const testRoleView = !options.requireClearGarrison && options.allowSingleRoleSnapshot === true && roleEntries.length > 0;
  if (!hasMemberList && !testRoleView) {
    return {
      blocked: true,
      reason: 'occupancy-unverifiable-single-role-snapshot',
      buildingId,
      isNeutral: building.isNeutral,
      otherLegions: [],
      occupantCount: sameTileCount,
      evidence: { roleCount: roleEntries.length, buildingKeys: building.rawKeys },
    };
  }

  return {
    blocked: false,
    reason: 'clear',
    buildingId,
    isNeutral: building.isNeutral,
    otherLegions: [],
    occupantCount: sameTileCount,
    evidence: { roleCount: roleEntries.length, sameTileCount, inspectedFields },
  };
}

/**
 * 角色死亡判定：严格区分行军、攻击中、空闲、战场结束与真实角色死亡。
 * 不将未经核实的普通 over 状态直接认定为死亡（需结合 d 增加或战场未结束的二次核验）。
 */
export function isBattlefieldEnded(snapshot) {
  return ['ended', 'finished', 'closed', 'over'].includes(String(snapshot?.state ?? '').toLowerCase());
}

export function assertBattlefieldActive(snapshot) {
  if (isBattlefieldEnded(snapshot)) {
    throw Object.assign(new Error('战场已结束'), { battlefieldEnded: true });
  }
}

export function attackEvidence(pending, role, building, legionId) {
  const after = counters(role);
  const hit = pending.aBBefore != null && after.aB > pending.aBBefore && role?.state === 'idle';
  const death = pending.dBefore != null && after.d > pending.dBefore && role?.state === 'over';
  const captured = Number(legionId) > 0 && building?.belongsLegionId === Number(legionId);
  // A partner can capture while our request is still settling. Only the actor's own
  // counters close a concurrent or uncertain V8 intent, even after the map changes owner.
  const publicClosure = captured && !pending.requirePersonalEvidence
    && (pending.settlementVersion !== 8 || role?.state === 'idle');
  return { hit, death, captured, resolved: hit || death || publicClosure };
}

// Live, reconnected and unselected attackers use the same attribution and no-damage guard.
export function settledAttack(record, role, building, proof, at, polls, reconciled) {
  const pending = record.pendingAttack;
  const after = counters(role);
  const hpDelta = pending.hpBefore != null && building.hP != null ? pending.hpBefore - building.hP : null;
  const entry = { ...pending, hpAfter: building.hP, hpDelta, hpDeltaMatchesSingleHit: proof.hit && hpDelta === 1,
    personalHit: proof.hit, captured: proof.captured, settlementPolls: polls, aBAfter: after.aB ?? null,
    dAfter: after.d ?? null, acceptedAt: record.lastAttackAcceptedAt, settledAt: at, reconciled };
  const capturePending = !proof.death && (proof.captured || building.hP === 0)
    ? { buildingId: pending.targetId, previousOwner: pending.previousOwner ?? record.target?.belongsLegionId } : null;
  const zeroHpRounds = proof.hit && !proof.captured && hpDelta != null && hpDelta <= 0 ? (record.zeroHpRounds || 0) + 1 : 0;
  const frozenTarget = zeroHpRounds >= 2
    ? { buildingId: pending.targetId, reason: 'consecutive-zero-hp-delta', at } : null;
  const changes = { pendingAttack: null, frozenTarget, capturePending, zeroHpRounds,
    lastAttackSettledAt: at, attackHistory: [...(record.attackHistory || []), entry],
    state: proof.death ? 'dead' : frozenTarget ? 'blocked' : capturePending ? 'occupation_pending' : 'ready',
    error: frozenTarget ? '连续两轮本号已结算但目标 HP 未下降，已停攻待核验' : null };
  return { entry, changes };
}

export function detectRoleDeath(role, baseline = null, snapshot = null) {
  if (!role || typeof role !== 'object') {
    return { isDead: false, candidateOver: false, reason: 'missing-role', evidence: null };
  }
  const bfState = snapshot?.state ?? null;
  const battlefieldEnded = isBattlefieldEnded(snapshot);
  const d = integer(role.d);
  const baselineD = integer(baseline?.d);
  const revive = integer(role.revive);
  const evidence = {
    state: role.state ?? null,
    d,
    baselineD,
    revive,
    battlefieldState: bfState,
  };

  if (battlefieldEnded) {
    return { isDead: false, candidateOver: false, reason: 'battlefield-ended', evidence };
  }
  if (role.state !== 'over') {
    return { isDead: false, candidateOver: false, reason: `role-state-${role.state || 'unknown'}`, evidence };
  }
  if (baselineD != null && d != null && d > baselineD) {
    return { isDead: true, candidateOver: true, reason: 'over-and-death-counter-increased', evidence };
  }
  if (baselineD == null && d != null && d > 0) {
    return { isDead: true, candidateOver: true, reason: 'over-with-positive-death-counter', evidence };
  }
  // state === 'over' 但 d 未增加：标记为 candidateOver，需要二次刷新核验而非直接误判
  return { isDead: false, candidateOver: true, reason: 'over-without-death-counter-increase', evidence };
}

/**
 * 检查当前攻击冷却是否满足：同时遵守默认 6s 间隔与 5s 最低规则硬约束。
 */
export function computeAttackCooldownMs(record, nowMs, intervalMs = ATTACK_INTERVAL_MS) {
  const effectiveInterval = Math.max(MIN_RULE_ATTACK_INTERVAL_MS, Number(intervalMs) || ATTACK_INTERVAL_MS);
  const lastRequest = Number(record?.lastAttackRequestAt) || 0;
  const lastAccepted = Number(record?.lastAttackAcceptedAt) || 0;
  const lastEffective = Math.max(lastRequest, lastAccepted);
  const persistedNext = Number(record?.nextAllowedAttackAt) || 0;
  const ruleFloorNext = lastEffective > 0 ? lastEffective + MIN_RULE_ATTACK_INTERVAL_MS : 0;
  const targetNext = Math.max(
    persistedNext,
    ruleFloorNext,
    lastEffective > 0 ? lastEffective + effectiveInterval : 0,
  );
  return Math.max(0, targetNext - nowMs);
}

let stateDbPromise = null;
async function openStateDb() {
  if (typeof indexedDB === 'undefined') return null;
  if (!stateDbPromise) {
    stateDbPromise = openDB(SALT_TEST_STATE_DB_NAME, 1, {
      upgrade(instance) {
        if (!instance.objectStoreNames.contains('attackRounds')) {
          instance.createObjectStore('attackRounds', { keyPath: 'id' });
        }
      },
    }).catch(() => {
      stateDbPromise = null;
      return null;
    });
  }
  return stateDbPromise;
}

/**
 * 盐场测试独立持久化存储（命名空间 xyzw_salt_test_v1 + 可选 IndexedDB 多轮历史归档）。
 * 与原 xyzw_salt_once_v1 完全隔离。
 */
export function createSaltTestRecordStore(storage, options = {}) {
  const key = options.storageKey || SALT_TEST_STORAGE_KEY;
  const read = () => {
    if (!storage) throw new Error('盐场测试本地记录存储不可用，禁止执行');
    const raw = storage.getItem(key);
    const data = JSON.parse(raw || '{}');
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('盐场测试记录损坏，禁止执行');
    }
    return data;
  };
  return {
    listBattlefield(battlefieldId) {
      const selected = [];
      for (const [key, record] of Object.entries(read())) {
        const [bf, role] = JSON.parse(key);
        if (String(bf) !== String(battlefieldId)) continue;
        if (!record || !Object.hasOwn(SALT_TEST_LABELS, record.state)
          || String(record.battlefieldId) !== String(bf) || String(record.roleCodeId) !== String(role)) {
          throw new Error('盐场测试账号记录格式异常，禁止执行');
        }
        selected.push(record);
      }
      return selected;
    },
    get(battlefieldId, roleCodeId) {
      const recordKey = JSON.stringify([String(battlefieldId), String(roleCodeId)]);
      const record = read()[recordKey];
      if (record && (
        !SALT_TEST_LABELS[record.state]
        || String(record.battlefieldId) !== String(battlefieldId)
        || String(record.roleCodeId) !== String(roleCodeId)
      )) {
        throw new Error('盐场测试账号记录格式异常，禁止执行');
      }
      return record || null;
    },
    save(record) {
      const data = read();
      const recordKey = JSON.stringify([String(record.battlefieldId), String(record.roleCodeId)]);
      const compact = {
        ...record,
        // Keep persisted rows readable after a P2 rollback. The coordinator
        // rebuilds the actual freeze exclusively from its owner's saved intent.
        state: record.state === 'teammate_frozen' ? 'teammate_pending' : record.state,
        attackHistory: Array.isArray(record.attackHistory)
          ? record.attackHistory.slice(-MAX_HISTORY_IN_LOCAL_STORAGE)
          : [],
      };
      data[recordKey] = compact;
      storage.setItem(key, JSON.stringify(data));
    },
    async archiveRound(roundEntry) {
      if (options.disableIndexedDb) return;
      try {
        const db = await openStateDb();
        if (db) await db.put('attackRounds', roundEntry);
      } catch {
        /* 归档失败不阻断核心防重存储 */
      }
    },
  };
}
