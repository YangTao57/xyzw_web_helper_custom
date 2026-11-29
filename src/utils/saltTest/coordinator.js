import {
  attackEvidence,
  settledAttack,
  inspectBuildingOccupancy,
  samePosition,
  originEvidence,
  readBuildingState,
  saltTestNavigationPlan,
  saltTestTargetLegal,
} from './model.js';

// SALT_TEST_V7_20261129

export function legionGroupKey(battlefieldId, legionId) {
  return `${String(battlefieldId)}:${String(legionId)}`;
}

/**
 * 多军团协调器：
 * 1. 按 battlefieldId + legionID 严格隔离不同俱乐部的账号、目标、HP、攻击次数与占领记录；
 * 2. 同一军团内优先集中攻击同一个目标，通过目标级发攻许可与在途计数防止残血并发溢出；
 * 3. 支持军团内错峰槽位分配，实现同军团账号轮流攻击；
 * 4. 同战场跨军团维护目标占用表，检测并避让不同军团对同一中立据点的冲突。
 */
export class SaltTestCoordinator {
  constructor({ occupancyOptions = {}, diagnostic = null } = {}) {
    this.occupancyOptions = occupancyOptions;
    this.diagnostic = diagnostic;
    this.battlefields = new Map();
    this.restoredBattlefields = new Set();
  }

  getBattlefield(battlefieldId) {
    const key = String(battlefieldId);
    let bf = this.battlefields.get(key);
    if (!bf) {
      bf = {
        battlefieldId: key,
        groups: new Map(),
      };
      this.battlefields.set(key, bf);
    }
    return bf;
  }

  getGroup(battlefieldId, legionId) {
    const bf = this.getBattlefield(battlefieldId);
    const lKey = String(legionId);
    let group = bf.groups.get(lKey);
    if (!group) {
      group = {
        key: legionGroupKey(battlefieldId, legionId),
        battlefieldId: String(battlefieldId),
        legionId: Number(legionId),
        strongholdId: null,
        accounts: new Map(), // roleCodeId -> { tokenId, state, slotIndex }
        currentTarget: null,
        targetHp: null,
        targetMaxHp: null,
        captureState: 'idle',
        claims: new Map(), // buildingId -> roles still assigned
        pendingCaptures: new Map(), // buildingId -> previous owner
        batchCaptures: new Set(),
        captureCredits: new Map(),
        newCaptureCount: 0,
        verifiedBattles: new Map(), // buildingId -> last observed friendly combat ID and role
        observers: new Map(), // one read-only observation loop per target, shared by waiting runners
        turns: new Map(), // FIFO handoff between local attackers; waiting runners hold no socket
        inFlightAttacks: new Map(), // buildingId -> Set<roleCodeId>
        pendingVerificationTargets: new Map(), // buildingId -> (roleCodeId -> unresolved attack)
        attackCount: 0,
        occupiedTargets: [],
        blockedTargets: new Set(),
        deadRoles: new Set(),
        failedRoles: new Set(),
      };
      bf.groups.set(lKey, group);
    }
    return group;
  }

  registerRole({ battlefieldId, legionId, roleCodeId, tokenId, role = null, snapshot = null }) {
    const group = this.getGroup(battlefieldId, legionId);
    const id = String(roleCodeId);
    const existing = group.accounts.get(id);
    const slotIndex = existing ? existing.slotIndex : group.accounts.size;
    group.accounts.set(id, {
      tokenId,
      roleCodeId: id,
      state: role?.state ?? 'unknown',
      slotIndex,
    });
    if (!group.strongholdId && role && snapshot?.buildingData) {
      const origin = originEvidence(role, snapshot.buildingData, snapshot);
      group.strongholdId = origin.ownStrongholds?.[0]
        || origin.reported?.find(r => r.valueValid)?.strongholdId
        || null;
    }
    return group;
  }

  /**
   * 页面刷新后将账号持久化记录中的目标认领、集火目标、待核验冻结及占领状态回填至新协调器。
   */
  restoreBattlefield(battlefieldId, records) {
    const key = String(battlefieldId);
    if (this.restoredBattlefields.has(key)) return;
    for (const record of records.listBattlefield(battlefieldId)) {
      this.restoreRoleRecord({ battlefieldId, legionId: record.legionId, roleCodeId: record.roleCodeId, record });
    }
    this.restoredBattlefields.add(key);
  }

  restoreRoleRecord({ battlefieldId, legionId, roleCodeId, record }) {
    if (!record || !(Number(legionId) > 0)) return;
    const group = this.getGroup(battlefieldId, legionId);
    for (const item of record.occupiedTargets || []) {
      if (item?.buildingId && !group.occupiedTargets.some(x => x.buildingId === item.buildingId
        && (item.seizeTime == null ? x.capturedAt === item.capturedAt : x.seizeTime === item.seizeTime))) {
        group.occupiedTargets.push({ ...item });
      }
    }
    const pendingCapture = record.capturePending?.buildingId || (record.state === 'occupation_pending' && record.target?.buildingId);
    if (pendingCapture) {
      this.markCapturePending(battlefieldId, legionId, pendingCapture, record.capturePending?.previousOwner ?? record.target?.belongsLegionId);
    }
    if (record.state === 'dead' && !record.pendingAttack) {
      this.markRoleDead(battlefieldId, legionId, roleCodeId);
      return;
    }
    const target = record.target?.buildingId;
    if (target && (record.marchIntentAt || record.pendingAttack || record.state === 'occupation_pending'
      || ['submitting', 'marching', 'accelerating', 'waiting_arrival', 'ready', 'attacking'].includes(record.state))) {
      this.claimTarget(battlefieldId, legionId, target, roleCodeId);
      if (!group.currentTarget) group.currentTarget = { ...record.target };
    }
    const frozen = record.frozenTarget;
    const frozenId = record.pendingAttack?.targetId || frozen?.buildingId;
    if (frozenId) {
      this.markTargetVerificationPending(battlefieldId, legionId, frozenId, {
        roleCodeId, reason: frozen?.reason || 'restored-attack-intent', round: record.pendingAttack?.round,
      });
      if (frozen?.reason === 'consecutive-zero-hp-delta') group.blockedTargets.add(frozenId);
    }
  }

  markTargetVerificationPending(battlefieldId, legionId, buildingId, { roleCodeId, reason = 'attack_unknown', round } = {}) {
    if (!buildingId || roleCodeId == null) return;
    const group = this.getGroup(battlefieldId, legionId);
    if (!group.pendingVerificationTargets.has(buildingId)) group.pendingVerificationTargets.set(buildingId, new Map());
    group.pendingVerificationTargets.get(buildingId).set(String(roleCodeId), {
      roleCodeId: String(roleCodeId), reason, round, mode: 'freeze-all',
    });
  }

  clearTargetVerificationPending(battlefieldId, legionId, buildingId, roleCodeId) {
    const group = this.getGroup(battlefieldId, legionId);
    const owners = group.pendingVerificationTargets.get(buildingId);
    const old = owners?.get(String(roleCodeId));
    owners?.delete(String(roleCodeId));
    if (old?.reason === 'consecutive-zero-hp-delta'
      && ![...owners.values()].some(item => item.reason === 'consecutive-zero-hp-delta')) {
      group.blockedTargets.delete(buildingId);
    }
    if (owners?.size === 0) group.pendingVerificationTargets.delete(buildingId);
  }

  getTargetVerificationFreeze(battlefieldId, legionId, buildingId) {
    const owners = this.getGroup(battlefieldId, legionId).pendingVerificationTargets.get(buildingId);
    return owners?.values().next().value ?? null;
  }

  // A later batch may omit the original attacker. Reconcile only against that role's own
  // counters in the latest read, or an authoritative change to our ownership.
  reconcileAbsentRoles(session, legionId, records, now) {
    const { battlefieldId, snapshot } = session;
    const group = this.getGroup(battlefieldId, legionId);
    for (const [targetId, owners] of group.pendingVerificationTargets) {
      for (const id of owners.keys()) {
        if (group.accounts.has(id)) continue;
        const record = records.get(battlefieldId, id);
        const pending = record?.pendingAttack;
        if (pending?.targetId !== targetId) {
          if (record?.frozenTarget?.reason !== 'consecutive-zero-hp-delta') continue;
          const role = snapshot.roles?.[id];
          if (role?.state === 'over' && record.deathBaseline?.d != null && role.d > record.deathBaseline.d) {
            records.save({ ...record, state: 'dead', frozenTarget: null, deadAt: now, updatedAt: now });
            this.clearTargetVerificationPending(battlefieldId, legionId, targetId, id);
            this.markRoleDead(battlefieldId, legionId, id);
          } else if (readBuildingState(snapshot, targetId).belongsLegionId === Number(legionId)) {
            const previousOwner = record.target?.belongsLegionId ?? null;
            records.save({ ...record, frozenTarget: null, state: 'occupation_pending',
              capturePending: { buildingId: targetId, previousOwner }, updatedAt: now, error: null });
            this.clearTargetVerificationPending(battlefieldId, legionId, targetId, id);
            this.markCapturePending(battlefieldId, legionId, targetId, previousOwner);
          }
          continue;
        }
        const role = snapshot.roles?.[id];
        const building = readBuildingState(snapshot, targetId);
        const proof = attackEvidence(pending, role, building, legionId);
        if (!proof.resolved) continue;
        const { entry, changes } = settledAttack(record, role, building, proof, now, 1, true);
        const { capturePending, frozenTarget } = changes;
        records.save({ ...record, ...changes, updatedAt: now });
        this.clearTargetVerificationPending(battlefieldId, legionId, targetId, id);
        if (frozenTarget) {
          this.markTargetVerificationPending(battlefieldId, legionId, targetId, { roleCodeId: id, reason: frozenTarget.reason, round: pending.round });
          group.blockedTargets.add(targetId);
        }
        if (proof.hit) this.recordAttackProgress(battlefieldId, legionId, targetId, building.hP);
        void records.archiveRound?.({ id: `${battlefieldId}:${id}:${pending.round}:${pending.requestAt}`,
          roleCodeId: id, battlefieldId, legionId, ...entry });
        if (proof.death) this.markRoleDead(battlefieldId, legionId, id);
        if (capturePending) this.markCapturePending(battlefieldId, legionId, targetId, capturePending.previousOwner);
      }
    }
    if (!group.pendingCaptures.size) return;
    // Only reread durable records once ownership has actually changed.
    const settledTargets = new Map();
    for (const [id, previous] of group.pendingCaptures) {
      const building = readBuildingState(snapshot, id);
      if (building.belongsLegionId > 0 && (building.belongsLegionId === Number(legionId)
        || (previous != null && building.belongsLegionId !== Number(previous)))) settledTargets.set(id, building);
    }
    if (!settledTargets.size) return;
    for (const record of records.listBattlefield(battlefieldId)) {
      const id = String(record.roleCodeId);
      if (Number(record.legionId) !== Number(legionId) || (group.accounts.has(id) && !group.deadRoles.has(id)) || record.pendingAttack) continue;
      const targetId = record.capturePending?.buildingId || (record.state === 'occupation_pending' && record.target?.buildingId);
      const building = settledTargets.get(targetId);
      if (!building) continue;
      const own = building.belongsLegionId === Number(legionId);
      const previousOwner = record.capturePending?.previousOwner ?? record.target?.belongsLegionId;
      if (!own && (previousOwner == null || building.belongsLegionId === Number(previousOwner))) continue;
      const info = { buildingId: targetId, roleCodeId: id, legionId, previousOwner, newOwner: building.belongsLegionId,
        capturedAt: now, seizeTime: building.seizeTime, protectTime: building.protectTime };
      const history = record.occupiedTargets || [];
      const added = own && !this.captureAlreadyKnown(battlefieldId, legionId, info);
      records.save({ ...record, state: record.state === 'dead' ? 'dead' : own ? 'occupied' : 'blocked', updatedAt: now, capturePending: null,
        frozenTarget: null, target: null, marchIntentAt: null, marchStartedAt: null, marchAccepted: false,
        pendingAcceleration: null, marchId: null, occupiedTargets: added ? [...history, info] : history,
        error: own ? null : `据点 ${targetId} 已被其他军团(${building.belongsLegionId})占领` });
      if (own) this.markCaptureConfirmed(battlefieldId, legionId, targetId, info);
      else this.finishCapture(battlefieldId, legionId, targetId);
    }
  }

  /**
   * 为同军团账号分配错峰偏移（例如 3 个号按 0ms / 2000ms / 4000ms 错开），避免同毫秒齐射。
   */
  getRoleStaggerMs(battlefieldId, legionId, roleCodeId, attackIntervalMs = 6000) {
    const group = this.getGroup(battlefieldId, legionId);
    const active = [...group.accounts.keys()].filter(id => !group.deadRoles.has(id) && !group.failedRoles.has(id));
    const index = active.indexOf(String(roleCodeId));
    return index > 0 ? index * Math.floor(attackIntervalMs / active.length) : 0;
  }

  /**
   * 申请目标级发攻许可（串行门闩 + 残血保护）：
   * - 同军团同一目标同一时刻只允许 1 个账号处于发攻临界区，防止并发齐射；
   * - 若已知目标剩余 HP <= 当前在途攻击数（例如 HP=1 且已有队友在发攻），拒绝并发溢出。
   */
  tryAcquireAttackPermit(battlefieldId, legionId, buildingId, roleCodeId, observedHp = null) {
    const group = this.getGroup(battlefieldId, legionId);
    if (group.batchCaptures.has(buildingId)) {
      return { granted: false, reason: 'already-occupied' };
    }
    if (group.pendingCaptures.has(buildingId)) {
      return { granted: false, reason: 'capture-pending' };
    }
    const freeze = this.getTargetVerificationFreeze(battlefieldId, legionId, buildingId);
    if (freeze) return { granted: false, reason: 'target-verification-pending', freeze };
    if (group.blockedTargets.has(buildingId)) return { granted: false, reason: 'target-blocked' };
    if (observedHp != null && group.currentTarget?.buildingId === buildingId) {
      group.targetHp = group.targetHp == null ? observedHp : Math.min(group.targetHp, observedHp);
    }
    const effectiveHp = observedHp != null ? observedHp : group.targetHp;
    if (effectiveHp != null && effectiveHp <= 0) {
      return { granted: false, reason: 'hp-zero' };
    }

    let inFlight = group.inFlightAttacks.get(buildingId);
    if (!inFlight) {
      inFlight = new Set();
      group.inFlightAttacks.set(buildingId, inFlight);
    }
    const id = String(roleCodeId);
    // 同一时刻仅允许 1 个账号进入发攻临界区，且绝不超过已知剩余 HP
    if (inFlight.size >= 1) {
      return { granted: false, reason: 'teammate-attacking', inFlightCount: inFlight.size };
    }
    const next = group.turns.get(buildingId)?.keys().next().value;
    if (next != null && next !== id) return { granted: false, reason: 'teammate-queued' };
    if (effectiveHp != null && inFlight.size >= effectiveHp) {
      return { granted: false, reason: 'remaining-hp-reserved', inFlightCount: inFlight.size, effectiveHp };
    }
    inFlight.add(id);
    this.leaveTurn(group, buildingId, id);
    return { granted: true, reason: 'acquired' };
  }

  releaseAttackPermit(battlefieldId, legionId, buildingId, roleCodeId) {
    const group = this.getGroup(battlefieldId, legionId);
    const inFlight = group.inFlightAttacks.get(buildingId);
    if (!inFlight) return;
    inFlight.delete(String(roleCodeId));
    if (inFlight.size === 0) {
      group.inFlightAttacks.delete(buildingId);
      group.turns.get(buildingId)?.values().next().value?.();
    }
  }

  async waitForTurn(group, target, roleId, signal) {
    if (signal.aborted) throw new Error('任务已停止');
    if (!group.turns.has(target)) group.turns.set(target, new Map());
    const queue = group.turns.get(target);
    let onAbort;
    try {
      await new Promise((resolve, reject) => {
        onAbort = () => reject(new Error('任务已停止'));
        signal.addEventListener('abort', onAbort, { once: true });
        queue.set(roleId, resolve);
        if (!group.inFlightAttacks.get(target)?.size && queue.keys().next().value === roleId) resolve();
      });
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) this.leaveTurn(group, target, roleId);
    }
  }

  leaveTurn(group, target, roleId) {
    const queue = group.turns.get(target);
    if (!queue?.delete(roleId)) return;
    if (!queue.size) group.turns.delete(target);
    else if (!group.inFlightAttacks.get(target)?.size) queue.values().next().value();
  }

  inspectOccupancy(battlefieldId, legionId, buildingId, snapshot, options = this.occupancyOptions) {
    const group = this.getGroup(battlefieldId, legionId);
    const result = inspectBuildingOccupancy(buildingId, legionId, snapshot, {
      ...options, inFlightAttacks: group.inFlightAttacks.get(buildingId),
      verifiedBattle: group.verifiedBattles.get(buildingId),
    });
    if (result.waitForTeammate) group.verifiedBattles.set(buildingId, result.evidence);
    else group.verifiedBattles.delete(buildingId);
    return result;
  }

  observeTarget(battlefieldId, legionId, buildingId, read) {
    const observers = this.getGroup(battlefieldId, legionId).observers;
    if (observers.has(buildingId)) return observers.get(buildingId);
    const observation = Promise.resolve().then(read).finally(() => observers.delete(buildingId));
    observers.set(buildingId, observation);
    return observation;
  }

  blockTarget(battlefieldId, legionId, buildingId, roleCodeId) {
    this.getGroup(battlefieldId, legionId).blockedTargets.add(buildingId);
    this.releaseTarget(battlefieldId, legionId, buildingId, roleCodeId);
  }

  claimTarget(battlefieldId, legionId, buildingId, roleCodeId) {
    const group = this.getGroup(battlefieldId, legionId);
    const id = String(roleCodeId ?? 'group');
    for (const previous of group.claims.keys()) {
      if (previous !== buildingId) this.releaseTarget(battlefieldId, legionId, previous, id);
    }
    if (!group.claims.has(buildingId)) group.claims.set(buildingId, new Set());
    group.claims.get(buildingId).add(id);
  }

  releaseTarget(battlefieldId, legionId, buildingId, roleCodeId) {
    const group = this.getGroup(battlefieldId, legionId);
    const claims = group.claims.get(buildingId);
    claims?.delete(String(roleCodeId ?? 'group'));
    if (claims?.size) return;
    group.claims.delete(buildingId);
    if (group.currentTarget?.buildingId === buildingId) {
      group.currentTarget = null;
      group.targetHp = null;
      group.targetMaxHp = null;
      group.captureState = 'idle';
    }
  }

  getConflictingLegions(battlefieldId, legionId, buildingId) {
    return [...this.getBattlefield(battlefieldId).groups.values()]
      .filter(group => group.legionId !== Number(legionId) && (group.claims.has(buildingId)
        || group.pendingVerificationTargets.has(buildingId) || group.pendingCaptures.has(buildingId)))
      .map(group => group.legionId);
  }

  selectTarget({ battlefieldId, legionId, roleCodeId, role, snapshot, excluded = [] }) {
    const group = this.getGroup(battlefieldId, legionId);
    const denied = new Set(excluded);
    const buildingData = snapshot?.buildingData || {};
    const plan = saltTestNavigationPlan(role, buildingData, [...denied], snapshot);
    const currentId = group.currentTarget?.buildingId;
    // Navigation is per role, even when the destination is shared by the legion.
    const candidates = plan.candidates.filter(c => c.buildingId !== currentId);
    let shared = plan.candidates.find(c => c.buildingId === currentId);
    if (group.currentTarget && samePosition(role.position, group.currentTarget) && !denied.has(currentId)) {
      const tile = readBuildingState(snapshot, currentId);
      if (saltTestTargetLegal({ ...tile, liveConfirmed: tile.exists }, legionId)) {
        shared = { ...group.currentTarget, buildingHops: 0, distance: 0, path: [currentId] };
      }
    }
    if (shared) candidates.unshift(shared);
    const blockedCandidates = [];
    const crossLegionConflicts = [];

    for (const candidate of candidates) {
      if (group.blockedTargets.has(candidate.buildingId) || group.pendingVerificationTargets.has(candidate.buildingId) || group.pendingCaptures.has(candidate.buildingId)) {
        blockedCandidates.push({ buildingId: candidate.buildingId, reason: 'target-verification-pending' });
        continue;
      }
      if (group.batchCaptures.has(candidate.buildingId)) continue;
      const bState = readBuildingState(snapshot, candidate.buildingId);
      if (bState.hP == null) {
        blockedCandidates.push({ buildingId: candidate.buildingId, reason: 'building-hp-missing' });
        continue;
      }
      if (bState.hP === 0) {
        blockedCandidates.push({ buildingId: candidate.buildingId, reason: 'hp-already-zero' });
        continue;
      }
      const occupancy = this.inspectOccupancy(battlefieldId, legionId, candidate.buildingId, snapshot);
      if (occupancy.blocked && !occupancy.waitForTeammate) {
        blockedCandidates.push({
          buildingId: candidate.buildingId,
          reason: occupancy.reason,
          otherLegions: occupancy.otherLegions,
          evidence: occupancy.evidence,
        });
        this.diagnostic?.record('occupation.target.blocked', {
          battlefieldId: String(battlefieldId),
          legionID: Number(legionId),
          buildingId: candidate.buildingId,
          buildingType: bState.type,
          hP: bState.hP,
          belongsLegionId: bState.belongsLegionId,
          reason: occupancy.reason,
          otherLegions: occupancy.otherLegions,
          evidence: occupancy.evidence,
        });
        continue;
      }
      if (bState.isNeutral) {
        const conflicts = this.getConflictingLegions(battlefieldId, legionId, candidate.buildingId);
        if (conflicts.length > 0) {
          crossLegionConflicts.push({
            buildingId: candidate.buildingId,
            conflictingLegions: conflicts,
          });
          this.diagnostic?.record('occupation.target.blocked', {
            battlefieldId: String(battlefieldId),
            legionID: Number(legionId),
            buildingId: candidate.buildingId,
            buildingType: bState.type,
            hP: bState.hP,
            belongsLegionId: bState.belongsLegionId,
            reason: 'cross-legion-target-conflict',
            otherLegions: conflicts,
          });
          continue;
        }
      }

      const selected = { ...candidate, hP: bState.hP, maxHP: bState.maxHP };
      group.currentTarget = selected;
      group.targetHp = bState.hP;
      group.targetMaxHp = bState.maxHP;
      group.captureState = 'attacking';
      this.claimTarget(battlefieldId, legionId, selected.buildingId, roleCodeId ?? role.codeIdV2);
      this.diagnostic?.record('occupation.target.selected', {
        battlefieldId: String(battlefieldId),
        legionID: Number(legionId),
        buildingId: selected.buildingId,
        buildingType: bState.type,
        hP: bState.hP,
        maxHP: bState.maxHP,
        belongsLegionId: bState.belongsLegionId,
        typePriority: selected.score,
        mapPoints: selected.mapPoints,
        buildingHops: selected.buildingHops,
        distance: selected.distance,
        path: selected.path,
      });
      return {
        target: selected,
        reusedGroupTarget: selected.buildingId === currentId,
        blockedCandidates,
        crossLegionConflicts,
      };
    }

    return {
      target: null,
      reusedGroupTarget: false,
      blockedCandidates,
      crossLegionConflicts,
    };
  }

  recordAttackProgress(battlefieldId, legionId, buildingId, hpAfter) {
    const group = this.getGroup(battlefieldId, legionId);
    group.attackCount++;
    if (group.currentTarget?.buildingId === buildingId && hpAfter != null) {
      group.targetHp = hpAfter;
    }
  }

  markCapturePending(battlefieldId, legionId, buildingId, previousOwner) {
    const group = this.getGroup(battlefieldId, legionId);
    if (!group.pendingCaptures.has(buildingId)) group.pendingCaptures.set(buildingId, previousOwner);
    if (group.currentTarget?.buildingId === buildingId) {
      group.targetHp = 0;
      group.captureState = 'pending';
    }
  }

  finishCapture(battlefieldId, legionId, buildingId) {
    const group = this.getGroup(battlefieldId, legionId);
    group.pendingCaptures.delete(buildingId);
    group.blockedTargets.delete(buildingId);
    group.claims.delete(buildingId);
    this.releaseTarget(battlefieldId, legionId, buildingId);
  }

  captureAlreadyKnown(battlefieldId, legionId, details) {
    const group = this.getGroup(battlefieldId, legionId);
    return group.batchCaptures.has(details.buildingId) || group.occupiedTargets.some(item =>
      item.buildingId === details.buildingId && (details.seizeTime == null || item.seizeTime === details.seizeTime));
  }

  markCaptureConfirmed(battlefieldId, legionId, buildingId, details = {}) {
    const group = this.getGroup(battlefieldId, legionId);
    const added = !this.captureAlreadyKnown(battlefieldId, legionId, { ...details, buildingId });
    if (added) {
      group.occupiedTargets.push({ buildingId, ...details });
      group.newCaptureCount++;
      const id = String(details.roleCodeId);
      if (!group.captureCredits.has(id)) group.captureCredits.set(id, new Set());
      group.captureCredits.get(id).add(buildingId);
    }
    group.batchCaptures.add(buildingId);
    this.finishCapture(battlefieldId, legionId, buildingId);
    return added;
  }

  isTargetStoppedForGroup(battlefieldId, legionId, buildingId) {
    const group = this.getGroup(battlefieldId, legionId);
    if (group.batchCaptures.has(buildingId)) return 'occupied';
    if (group.pendingCaptures.has(buildingId)) return 'pending';
    if (group.pendingVerificationTargets.has(buildingId)) return 'verification_pending';
    if (group.blockedTargets.has(buildingId)) return 'blocked';
    return null;
  }

  markRoleDead(battlefieldId, legionId, roleCodeId) {
    const group = this.getGroup(battlefieldId, legionId);
    group.deadRoles.add(String(roleCodeId));
    for (const targetId of group.claims.keys()) this.releaseTarget(battlefieldId, legionId, targetId, roleCodeId);
    for (const [target, set] of group.inFlightAttacks) {
      if (set.has(String(roleCodeId))) this.releaseAttackPermit(battlefieldId, legionId, target, roleCodeId);
    }
    const acc = group.accounts.get(String(roleCodeId));
    if (acc) acc.state = 'dead';
  }

  markRoleFailed(battlefieldId, legionId, roleCodeId) {
    const group = this.getGroup(battlefieldId, legionId);
    group.failedRoles.add(String(roleCodeId));
    for (const [target, set] of group.inFlightAttacks) {
      if (set.has(String(roleCodeId))) this.releaseAttackPermit(battlefieldId, legionId, target, roleCodeId);
    }
    const acc = group.accounts.get(String(roleCodeId));
    if (acc) acc.state = 'failed';
  }

  summarize() {
    const summary = {};
    for (const [bfId, bf] of this.battlefields.entries()) {
      summary[bfId] = {};
      for (const [lKey, group] of bf.groups.entries()) {
        summary[bfId][lKey] = {
          legionId: group.legionId,
          strongholdId: group.strongholdId,
          accountCount: group.accounts.size,
          currentTarget: group.currentTarget?.buildingId ?? null,
          targetHp: group.targetHp,
          captureState: group.captureState,
          attackCount: group.attackCount,
          occupiedTargets: group.occupiedTargets,
          batchOccupiedCount: group.newCaptureCount,
          pendingVerificationTargets: [...group.pendingVerificationTargets.keys()],
          deadRoles: [...group.deadRoles],
          failedRoles: [...group.failedRoles],
        };
      }
    }
    return summary;
  }
}
