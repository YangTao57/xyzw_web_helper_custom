import {
  attackEvidence,
  buildingScoreOfType,
  chooseBalanced,
  compareTargetPriority,
  idOfPosition,
  parseBuildingId,
  shuffled,
  targetPriorityKey,
  settledAttack,
  inspectBuildingOccupancy,
  originEvidence,
  readBuildingState,
  saltTestNavigationPlan,
  saltTestPhaseAt,
  saltTestTargetLegal,
} from './model.js';

export function legionGroupKey(battlefieldId, legionId) {
  return `${String(battlefieldId)}:${String(legionId)}`;
}

// SALT_TEST_V8_20261207_P1
export class SaltTestCoordinator {
  constructor({ occupancyOptions = {}, diagnostic = null, random = Math.random } = {}) {
    this.occupancyOptions = occupancyOptions;
    this.diagnostic = diagnostic;
    this.random = random;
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
        sharedBattlefield: null,
        strongholdAnchor: null,
        targets: new Map(),
        roleTargets: new Map(),
        currentTarget: null, // last selection for older diagnostic consumers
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
        turns: new Map(), // FIFO waiters release their own sockets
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

  registerRole({ battlefieldId, legionId, roleCodeId, tokenId, role = null, observation = null }) {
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
    if (observation) this.updateShared(group, id, observation);
    return group;
  }

  targetState(group, buildingId) {
    if (!group.targets.has(buildingId)) {
      const state = { buildingId, hP: null, maxHP: null, type: null, point: null,
        belongsLegionId: null, lastObservedAt: null, peakInFlight: 0,
        get assignedRoles() { return group.claims.get(buildingId) || new Set(); },
        get inFlightAttacks() { return group.inFlightAttacks.get(buildingId) || new Set(); },
        get pendingVerification() { return group.pendingVerificationTargets.get(buildingId) || new Map(); },
        get pendingCapture() { return group.pendingCaptures.has(buildingId); },
        get blocked() { return group.blockedTargets.has(buildingId); },
        get occupied() { return group.batchCaptures.has(buildingId) || Boolean(group.sharedBattlefield?.confirmedOccupied.has(buildingId)); } };
      group.targets.set(buildingId, state);
      if (group.sharedBattlefield) this.observeBuilding(group, state, group.sharedBattlefield);
    }
    return group.targets.get(buildingId);
  }

  observeBuilding(group, state, view) {
    const tile = readBuildingState(view, state.buildingId);
    const changedOwner = state.lastObservedAt != null && tile.belongsLegionId != null
      && state.belongsLegionId != null && tile.belongsLegionId !== state.belongsLegionId;
    if (changedOwner && state.assignedRoles.size && tile.belongsLegionId > 0 && tile.belongsLegionId !== group.legionId) {
      group.blockedTargets.add(state.buildingId);
    }
    Object.assign(state, { type: tile.type, hP: tile.hP, maxHP: tile.maxHP, point: tile.raw?.point ?? null,
      belongsLegionId: tile.belongsLegionId, lastObservedAt: view.observedAt });
    this.wakeTurns(group, state.buildingId);
  }

  validObservation(group, roleId, observation) {
    const view = observation?.snapshot, id = String(roleId), role = view?.roles?.[id];
    return Boolean(view?.rolesSnapshotComplete && view.buildingData && view.marches && (view.legions || view.legionInfo)
      && group.accounts.has(id) && Number.isSafeInteger(observation.order)
      && String(view.id) === group.battlefieldId && String(observation.battlefieldId) === group.battlefieldId
      && String(observation.sourceRoleCodeId) === id && Number(role?.legionID) === group.legionId
      && String(role.codeIdV2 ?? role.codeId ?? id) === id);
  }

  updateShared(group, roleId, observation) {
    const view = observation?.snapshot, id = String(roleId), role = view?.roles?.[id];
    const context = { battlefieldId: group.battlefieldId, legionId: group.legionId, sourceRoleCodeId: id,
      observedAt: observation?.observedAt, order: observation?.order, revision: observation?.revision,
      serverVersion: view?.version ?? null };
    if (!this.validObservation(group, id, observation)) {
      this.diagnostic?.record('battlefield.shared.identity-conflict', context);
      return false;
    }
    const previous = group.sharedBattlefield;
    const version = Number.isSafeInteger(view.version) ? view.version : null;
    const lastVersion = previous?.highestServerVersion ?? null;
    const olderVersion = version != null && lastVersion != null && version < lastVersion;
    if (previous && (olderVersion || observation.order <= previous.order)) {
      if (olderVersion || observation.order < previous.order) {
        this.diagnostic?.record('battlefield.shared.stale-rejected', { ...context, highestServerVersion: lastVersion });
      }
      return false;
    }
    const highestServerVersion = version ?? lastVersion;
    const newerVersion = version != null && lastVersion != null && version > lastVersion;
    const buildingData = { ...view.buildingData };
    const retainedDeletions = [];
    for (const [key, prior] of Object.entries(previous?.buildingData || {})) {
      if (!Object.hasOwn(buildingData, key) || buildingData[key] == null) {
        buildingData[key] = null;
      } else if (prior === null && !newerVersion) {
        // Request order alone cannot establish that a deleted building was recreated.
        buildingData[key] = null;
        retainedDeletions.push(key);
      }
    }
    const origin = originEvidence(role, buildingData, view);
    const ids = new Set([...origin.ownStrongholds, ...origin.reported.map(r => r.strongholdId)]);
    const [camp] = ids, tile = buildingData[camp];
    // A live owned base, or the legion's explicit camp corroborated by its role standing there.
    const conflictingTile = Object.hasOwn(buildingData, camp) && (tile == null
      || (tile.type != null && Number(tile.type) !== 4)
      || (tile.belongsLegionId != null && Number(tile.belongsLegionId) !== group.legionId));
    const corroborated = origin.ownStrongholds.includes(camp) || origin.reported.some(r => r.valueValid)
      && (camp === group.strongholdAnchor || Object.values(view.roles).some(r =>
        Number(r?.legionID) === group.legionId && idOfPosition(r.position) === camp));
    group.strongholdId = ids.size === 1 && camp && corroborated && !conflictingTile
      && (!group.strongholdAnchor || group.strongholdAnchor === camp) ? camp : null;
    if (group.strongholdId && !group.strongholdAnchor) {
      group.strongholdAnchor = camp;
      this.diagnostic?.record('battlefield.shared.stronghold-confirmed', { ...context, strongholdId: camp });
    } else if (!group.strongholdId && ids.size) {
      this.diagnostic?.record('battlefield.shared.identity-conflict', { ...context, reason: 'stronghold', candidates: [...ids] });
    }
    const confirmedOccupied = new Set(Object.keys(buildingData).filter(key => {
      const tile = buildingData[key];
      return tile && Number(tile.belongsLegionId) === group.legionId && buildingScoreOfType(tile.type) > 0;
    }));
    const shared = { ...view, ...context, highestServerVersion, buildingData, strongholdId: group.strongholdId, confirmedOccupied };
    group.sharedBattlefield = shared;
    for (const state of group.targets.values()) this.observeBuilding(group, state, shared);
    this.diagnostic?.record('battlefield.shared.updated', { ...context, highestServerVersion,
      ...(retainedDeletions.length ? { retainedDeletions } : {}), strongholdId: group.strongholdId,
      buildingCount: Object.values(buildingData).filter(Boolean).length, roleCount: Object.keys(view.roles).length,
      targets: [...group.targets.values()].map(t => [t.buildingId, t.hP, t.belongsLegionId]) });
    return true;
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
    const assigned = record.initialTargetAssignment;
    if (assigned?.buildingId && assigned.dispatchedAt == null && !assigned.invalidatedAt) {
      this.claimTarget(battlefieldId, legionId, assigned.buildingId, roleCodeId);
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
    const owners = group.pendingVerificationTargets.get(buildingId);
    if (!owners.has(String(roleCodeId))) this.diagnostic?.record('occupation.attack.freeze',
      { battlefieldId, legionId, buildingId, roleCodeId, round, reason, pendingCount: owners.size + 1 });
    owners.set(String(roleCodeId), {
      roleCodeId: String(roleCodeId), reason, round, mode: 'freeze-all',
    });
    this.wakeTurns(group, buildingId);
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
    if (owners?.size === 0) {
      group.pendingVerificationTargets.delete(buildingId);
      this.diagnostic?.record('occupation.attack.freeze.cleared', { battlefieldId, legionId, buildingId, roleCodeId });
      this.wakeTurns(group, buildingId);
    }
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
    const battlefield = group.sharedBattlefield ?? snapshot;
    for (const [targetId, owners] of group.pendingVerificationTargets) {
      for (const id of owners.keys()) {
        if (group.accounts.has(id)) continue;
        const record = records.get(battlefieldId, id);
        if (!record || this.batchTokens?.has(record.tokenId)) continue;
        const personalRole = snapshot.roles?.[id];
        if (!personalRole || Number(personalRole.legionID) !== Number(legionId)
          || String(personalRole.codeIdV2 ?? personalRole.codeId ?? id) !== id) continue;
        const pending = record.pendingAttack;
        if (pending?.targetId !== targetId) {
          if (record?.frozenTarget?.reason !== 'consecutive-zero-hp-delta') continue;
          const role = snapshot.roles?.[id];
          if (role?.state === 'over' && record.deathBaseline?.d != null && role.d > record.deathBaseline.d) {
            records.save({ ...record, state: 'dead', frozenTarget: null, deadAt: now, updatedAt: now });
            this.clearTargetVerificationPending(battlefieldId, legionId, targetId, id);
            this.markRoleDead(battlefieldId, legionId, id);
          } else if (readBuildingState(battlefield, targetId).belongsLegionId === Number(legionId)) {
            const previousOwner = record.target?.belongsLegionId ?? null;
            records.save({ ...record, frozenTarget: null, state: 'occupation_pending',
              capturePending: { buildingId: targetId, previousOwner }, updatedAt: now, error: null });
            this.clearTargetVerificationPending(battlefieldId, legionId, targetId, id);
            this.markCapturePending(battlefieldId, legionId, targetId, previousOwner);
          }
          continue;
        }
        const role = snapshot.roles?.[id];
        const building = readBuildingState(battlefield, targetId);
        const proof = attackEvidence(pending.settlementVersion === 8
          ? { ...pending, requirePersonalEvidence: true } : pending, role, building, legionId);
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
      const building = readBuildingState(battlefield, id);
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
      else this.finishCapture(battlefieldId, legionId, targetId, true);
    }
  }

  // Waiting order is per target. A woken role keeps its FIFO position until it revalidates.
  wakeTurns(group, buildingId) {
    const queue = group.turns.get(buildingId);
    if (!queue?.size) return;
    const state = group.targets.get(buildingId);
    const hp = state?.hP;
    const stopped = this.isTargetStoppedForGroup(group.battlefieldId, group.legionId, buildingId);
    const free = stopped || hp == null || hp <= 0 || state.belongsLegionId === group.legionId
      ? queue.size : Math.max(0, hp - state.inFlightAttacks.size);
    let i = 0;
    for (const [roleId, wake] of queue) {
      if (i++ >= free) break;
      if (stopped === 'verification_pending'
        && this.isTargetStoppedForGroup(group.battlefieldId, group.legionId, buildingId, roleId) === 'settling') continue;
      wake();
    }
  }

  tryAcquireAttackPermit(battlefieldId, legionId, buildingId, roleCodeId, observedHp = null, request = {}) {
    const group = this.getGroup(battlefieldId, legionId);
    const state = this.targetState(group, buildingId), id = String(roleCodeId);
    const authoritative = group.sharedBattlefield != null;
    const hp = !Number.isSafeInteger(observedHp) || (authoritative && state.hP == null) ? null
      : Math.min(observedHp, state.hP ?? observedHp);
    if (!authoritative) state.hP = hp;
    const inFlight = state.inFlightAttacks, queue = group.turns.get(buildingId);
    const detail = { battlefieldId, legionId, buildingId, roleCodeId: id, hP: hp, maxHP: state.maxHP,
      inFlightCount: inFlight.size, assignedCount: this.assignedCount(group, buildingId), ...request };
    const deny = reason => {
      this.diagnostic?.record('occupation.attack.permit.denied', { ...detail, reason });
      if (reason === 'hp-zero') this.diagnostic?.record('occupation.attack.hp-zero', detail);
      return { granted: false, reason, effectiveHp: hp, inFlightCount: inFlight.size };
    };
    if (state.occupied || state.belongsLegionId === Number(legionId)) return deny('already-occupied');
    if (state.pendingCapture) return deny('capture-pending');
    if (state.pendingVerification.size) return deny('target-verification-pending');
    if (state.blocked || group.deadRoles.has(id) || group.failedRoles.has(id)) return deny('target-blocked');
    if ((request.requireClearGarrison || state.belongsLegionId === -1 || state.belongsLegionId === 0)
      && this.getConflictingLegions(battlefieldId, legionId, buildingId).length) return deny('cross-legion-target-conflict');
    if (hp == null) return deny('hp-unknown');
    if (hp <= 0) return deny('hp-zero');
    if (!group.accounts.has(id) || group.roleTargets.get(id) !== buildingId) return deny('role-not-assigned');
    if ([...group.inFlightAttacks.values()].some(set => set.has(id))
      || [...group.pendingVerificationTargets.values()].some(owners => owners.has(id))) return deny('role-attack-pending');
    const free = hp - inFlight.size;
    if (free <= 0) return deny('remaining-hp-reserved');
    if (queue?.size) {
      const ahead = [...queue.keys()].indexOf(id);
      if ((ahead < 0 ? queue.size : ahead) >= free) return deny('teammate-queued');
    }
    inFlight.add(id);
    group.inFlightAttacks.set(buildingId, inFlight);
    state.peakInFlight = Math.max(state.peakInFlight, inFlight.size);
    this.leaveTurn(group, buildingId, id);
    const granted = { ...detail, inFlightCount: inFlight.size, effectiveHp: hp };
    this.diagnostic?.record('occupation.attack.permit.granted', granted);
    if (inFlight.size > 1) this.diagnostic?.record('occupation.attack.concurrent', granted);
    return { granted: true, reason: 'acquired', ...granted };
  }

  releaseAttackPermit(battlefieldId, legionId, buildingId, roleCodeId, reason = 'released') {
    const group = this.getGroup(battlefieldId, legionId);
    const active = group.inFlightAttacks.get(buildingId);
    if (!active?.delete(String(roleCodeId))) return;
    if (!active.size) group.inFlightAttacks.delete(buildingId);
    this.diagnostic?.record('occupation.attack.permit.released', { battlefieldId, legionId, buildingId,
      roleCodeId, reason, inFlightCount: active.size, hP: group.targets.get(buildingId)?.hP });
    this.wakeTurns(group, buildingId);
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
        queue.set(String(roleId), resolve);
        this.wakeTurns(group, target);
      });
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) this.leaveTurn(group, target, roleId);
    }
  }

  leaveTurn(group, target, roleId) {
    const queue = group.turns.get(target);
    if (!queue?.delete(String(roleId))) return;
    if (!queue.size) group.turns.delete(target);
    else this.wakeTurns(group, target);
  }

  inspectOccupancy(battlefieldId, legionId, buildingId, snapshot, options = this.occupancyOptions) {
    const group = this.getGroup(battlefieldId, legionId);
    const result = inspectBuildingOccupancy(buildingId, legionId, snapshot, {
      ...options, inFlightAttacks: group.inFlightAttacks.get(buildingId),
      verifiedBattle: group.verifiedBattles.get(buildingId),
    });
    if (result.waitForTeammate) group.verifiedBattles.set(buildingId, result.evidence);
    else group.verifiedBattles.delete(buildingId);
    const actors = result.evidence?.combatants;
    if (result.waitForTeammate && snapshot.rolesSnapshotComplete && actors?.length
      && actors.every(id => group.accounts.has(id) && group.inFlightAttacks.get(buildingId)?.has(id))) {
      return { ...result, blocked: false, waitForTeammate: false, reason: 'local-concurrent-combat' };
    }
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
    const group = this.getGroup(battlefieldId, legionId);
    group.blockedTargets.add(buildingId);
    this.wakeTurns(group, buildingId);
    this.releaseTarget(battlefieldId, legionId, buildingId, roleCodeId);
  }

  claimTarget(battlefieldId, legionId, buildingId, roleCodeId) {
    const group = this.getGroup(battlefieldId, legionId);
    const id = String(roleCodeId ?? 'group');
    for (const [target, active] of group.inFlightAttacks) {
      if (target !== buildingId && active.has(id)) return false;
    }
    for (const [target, owners] of group.pendingVerificationTargets) {
      if (target !== buildingId && owners.has(id)) return false;
    }
    for (const previous of group.claims.keys()) {
      if (previous !== buildingId) this.releaseTarget(battlefieldId, legionId, previous, id);
    }
    if (!group.claims.has(buildingId)) group.claims.set(buildingId, new Set());
    group.claims.get(buildingId).add(id);
    group.roleTargets.set(id, buildingId);
    this.targetState(group, buildingId);
    return true;
  }

  releaseTarget(battlefieldId, legionId, buildingId, roleCodeId) {
    const group = this.getGroup(battlefieldId, legionId);
    const claims = group.claims.get(buildingId);
    const id = String(roleCodeId ?? 'group');
    claims?.delete(id);
    if (group.roleTargets.get(id) === buildingId) group.roleTargets.delete(id);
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

  candidatesFor({ battlefieldId, legionId, roleCodeId, role, snapshot, excluded = [], preferredId, selectionPhase = 'early' }) {
    const nearby = selectionPhase === 'late';
    const group = this.getGroup(battlefieldId, legionId);
    const denied = new Set(excluded);
    const plan = saltTestNavigationPlan(role, snapshot.buildingData, [...denied], snapshot, { selectionPhase });
    const candidates = [...plan.candidates];
    const here = idOfPosition(role.position);
    // A restored or already assigned destination may be the actor's current tile (zero hops).
    const previous = group.targets.get(here);
    if (previous && !denied.has(here) && (preferredId === here || previous.assignedRoles.size)) {
      const tile = readBuildingState(snapshot, here);
      if (saltTestTargetLegal({ ...tile, liveConfirmed: tile.exists }, legionId)) {
        candidates.unshift({ ...parseBuildingId(here), id: here, buildingId: here, type: tile.type,
          score: buildingScoreOfType(tile.type), mapPoints: tile.raw?.point ?? null, belongsLegionId: tile.belongsLegionId,
          selectionPhase, buildingHops: 0, distance: 0, path: [here], lookaheadBestScore: 0, lookaheadHighCount: 0 });
      }
    }
    const eligible = [];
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
      if (bState.hP <= 0) {
        blockedCandidates.push({ buildingId: candidate.buildingId, reason: 'hp-already-zero' });
        continue;
      }
      const occupancy = this.inspectOccupancy(battlefieldId, legionId, candidate.buildingId, snapshot,
        nearby ? { ...this.occupancyOptions, requireClearGarrison: true } : this.occupancyOptions);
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
      if (bState.isNeutral || nearby) {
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

      eligible.push({ ...candidate, hP: bState.hP, maxHP: bState.maxHP });
    }
    return { eligible: eligible.sort(compareTargetPriority), blockedCandidates, crossLegionConflicts };
  }

  assignedCount(group, buildingId) {
    return [...(group.claims.get(buildingId) || [])].filter(id =>
      group.accounts.has(id) && !group.deadRoles.has(id) && !group.failedRoles.has(id)).length;
  }

  selectTarget(args) {
    const { battlefieldId, legionId, roleCodeId } = args;
    const group = this.getGroup(battlefieldId, legionId);
    const preferredId = args.preferredId ?? group.roleTargets.get(String(roleCodeId));
    const result = this.candidatesFor({ ...args, preferredId });
    const nearby = args.selectionPhase === 'late';
    // 只在共享视图与本人视图同时认可的点中排序，避免未知驻守点挡住其他安全候选。
    if (nearby && args.personalSnapshot && args.personalSnapshot !== args.snapshot) {
      const local = this.candidatesFor({ ...args, snapshot: args.personalSnapshot, preferredId });
      const byId = new Map(local.eligible.map(t => [t.buildingId, t]));
      result.eligible = result.eligible.flatMap(candidate => {
        const own = byId.get(candidate.buildingId);
        if (own && own.belongsLegionId === candidate.belongsLegionId) return [own];
        result.blockedCandidates.push({ buildingId: candidate.buildingId, reason: 'personal-view-unconfirmed' });
        return [];
      }).sort(compareTargetPriority);
    }
    const retained = result.eligible.find(c => c.buildingId === preferredId
      && (!nearby || !compareTargetPriority(c, result.eligible[0])));
    const target = retained || ((nearby || !args.requirePreferred) && chooseBalanced(result.eligible,
      id => this.assignedCount(group, id), this.random)) || null;
    if (target) {
      if (!this.claimTarget(battlefieldId, legionId, target.buildingId, roleCodeId ?? args.role.codeIdV2)) {
        result.blockedCandidates.push({ buildingId: target.buildingId, reason: 'role-attack-pending' });
        return { ...result, target: null, reusedGroupTarget: false };
      }
      group.currentTarget = target;
      group.targetHp = target.hP;
      group.targetMaxHp = target.maxHP;
      group.captureState = 'attacking';
      this.diagnostic?.record('occupation.target.selected', { battlefieldId, legionID: legionId, roleCodeId,
        ...target, typePriority: target.score, priorityKey: targetPriorityKey(target),
        selectionReason: !nearby ? 'score' : (target.belongsLegionId > 0 ? 'empty-enemy-fallback' : 'nearby-neutral') });
    }
    return { ...result, target, reusedGroupTarget: Boolean(retained) };
  }

  allocateInitial(group, runners) {
    const snapshot = group.sharedBattlefield;
    const allocationId = `${group.key}/${snapshot?.observedAt}/${snapshot?.order}`;
    // All sets are computed from this immutable frame before assigning the first account.
    const plans = [];
    const missingRole = runners.some(({ record }) => Number(snapshot?.roles?.[record.roleCodeId]?.legionID) !== group.legionId);
    if (!group.strongholdId || missingRole) {
      for (const runner of runners) runner.save({ state: 'idle_pending', error: '同军团完整角色表或大本营未核验，整组暂缓首次分配' });
      return [];
    }
    for (const runner of runners) {
      const r = runner.record, role = snapshot?.roles?.[r.roleCodeId];
      if (role.state !== 'idle' || idOfPosition(role.position) !== group.strongholdId) {
        runner.save({ state: 'idle_pending', error: '首次分配等待同团完整角色视图及本人在已核验大本营空闲' });
        continue;
      }
      const selectionPhase = saltTestPhaseAt(runner.now());
      const result = this.candidatesFor({ ...r, role, snapshot, excluded: r.excluded, selectionPhase });
      if (!result.eligible.length) {
        const blocked = result.blockedCandidates.length || result.crossLegionConflicts.length;
        runner.save({ state: blocked ? 'blocked' : 'no_target', error: '首次分配没有已核验且可达的合法目标' });
        continue;
      }
      const top = result.eligible.filter(c => !compareTargetPriority(c, result.eligible[0]));
      plans.push({ runner, top });
    }
    const assigned = [];
    for (const { runner, top } of shuffled(plans, this.random)) {
      const r = runner.record;
      const target = chooseBalanced(top, id => this.assignedCount(group, id), this.random);
      const assignment = { allocationVersion: 8, allocationId, strongholdId: group.strongholdId,
        buildingId: target.buildingId, previousOwner: target.belongsLegionId, priorityKey: targetPriorityKey(target), candidateIds: top.map(c => c.buildingId),
        selectionPhase: target.selectionPhase, assignedAt: runner.now(), dispatchedAt: null, reason: 'least-assigned-top-priority' };
      if (!this.claimTarget(r.battlefieldId, r.legionId, target.buildingId, r.roleCodeId)) {
        runner.save({ state: 'attack_unknown', error: '本人已有未结算攻击，暂停首次分配' });
        continue;
      }
      try {
        runner.save({ initialTargetAssignment: assignment });
      } catch (error) {
        this.releaseTarget(r.battlefieldId, r.legionId, target.buildingId, r.roleCodeId);
        throw error;
      }
      assigned.push(runner);
    }
    const counts = Object.fromEntries([...group.claims.keys()].map(key => [key, this.assignedCount(group, key)]));
    for (const runner of assigned) {
      const r = runner.record;
      const info = { battlefieldId: r.battlefieldId, legionId: r.legionId, roleCodeId: r.roleCodeId,
        ...r.initialTargetAssignment, counts, restored: false };
      this.diagnostic?.record('allocation.priority.group', info);
      this.diagnostic?.record('allocation.assignment', info);
    }
    return assigned;
  }

  recordAttackProgress(battlefieldId, legionId, buildingId, hpAfter) {
    const group = this.getGroup(battlefieldId, legionId);
    group.attackCount++;
    const state = this.targetState(group, buildingId);
    if (hpAfter != null && state.hP != null) state.hP = Math.min(state.hP, hpAfter);
    this.wakeTurns(group, buildingId);
    if (group.currentTarget?.buildingId === buildingId && hpAfter != null) {
      group.targetHp = hpAfter;
    }
  }

  markCapturePending(battlefieldId, legionId, buildingId, previousOwner) {
    const group = this.getGroup(battlefieldId, legionId);
    if (!group.pendingCaptures.has(buildingId)) group.pendingCaptures.set(buildingId, previousOwner);
    this.wakeTurns(group, buildingId);
    if (group.currentTarget?.buildingId === buildingId) {
      group.targetHp = 0;
      group.captureState = 'pending';
    }
  }

  finishCapture(battlefieldId, legionId, buildingId, takenByOther = false) {
    const group = this.getGroup(battlefieldId, legionId);
    group.pendingCaptures.delete(buildingId);
    if (takenByOther) group.blockedTargets.add(buildingId);
    else group.blockedTargets.delete(buildingId);
    for (const id of group.claims.get(buildingId) || []) group.roleTargets.delete(id);
    group.claims.delete(buildingId);
    this.wakeTurns(group, buildingId);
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
    group.sharedBattlefield?.confirmedOccupied.add(buildingId);
    this.finishCapture(battlefieldId, legionId, buildingId);
    return added;
  }

  isTargetStoppedForGroup(battlefieldId, legionId, buildingId, roleCodeId = null) {
    const group = this.getGroup(battlefieldId, legionId);
    const pending = group.pendingVerificationTargets.get(buildingId);
    if (pending) {
      const active = group.inFlightAttacks.get(buildingId);
      const id = roleCodeId == null ? null : String(roleCodeId);
      if (id == null || pending.has(id) || active?.has(id)) return 'verification_pending';
      // Public ownership can end a bystander's visit; it never settles another role's attack.
      const occupied = group.sharedBattlefield?.confirmedOccupied ?? group.batchCaptures;
      if (occupied.has(buildingId)) return 'occupied';
      if (active?.size) return 'settling';
      return 'verification_pending';
    }
    if (group.batchCaptures.has(buildingId)) return 'occupied';
    if (group.pendingCaptures.has(buildingId)) return 'pending';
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
          sharedOrder: group.sharedBattlefield?.order ?? null,
          targets: [...group.targets.values()].map(s => ({ buildingId: s.buildingId, hP: s.hP,
            maxHP: s.maxHP, owner: s.belongsLegionId, assigned: s.assignedRoles.size,
            inFlight: s.inFlightAttacks.size, peakInFlight: s.peakInFlight, pending: s.pendingVerification.size })),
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
