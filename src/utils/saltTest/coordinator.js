import {
  inspectBuildingOccupancy,
  originEvidence,
  readBuildingState,
  saltTestNavigationPlan,
  saltTestTargetLegal,
} from './model.js';

// SALT_TEST_V4_20261127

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
  }

  getBattlefield(battlefieldId) {
    const key = String(battlefieldId);
    let bf = this.battlefields.get(key);
    if (!bf) {
      bf = {
        battlefieldId: key,
        groups: new Map(),
        targetClaims: new Map(), // buildingId -> Set<legionIdStr>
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
        captureState: 'idle', // idle | attacking | pending | occupied
        inFlightAttacks: new Map(), // buildingId -> Set<roleCodeId>
        pendingVerificationTargets: new Map(), // buildingId -> { roleCodeId, reason, mode: 'freeze-all' | 'block-others', at }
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
  restoreRoleRecord({ battlefieldId, legionId, roleCodeId, record }) {
    if (!record || legionId == null) return;
    const group = this.getGroup(battlefieldId, legionId);
    const id = String(roleCodeId);

    if (Array.isArray(record.occupiedTargets)) {
      for (const item of record.occupiedTargets) {
        if (item?.buildingId && !group.occupiedTargets.some(x => x.buildingId === item.buildingId)) {
          group.occupiedTargets.push({ ...item });
        }
      }
    }

    if (Array.isArray(record.blockedTargets)) {
      for (const bId of record.blockedTargets) {
        if (bId) group.blockedTargets.add(bId);
      }
    }

    if (record.frozenTarget?.buildingId) {
      this.markTargetVerificationPending(battlefieldId, legionId, record.frozenTarget.buildingId, {
        roleCodeId: id,
        reason: record.frozenTarget.reason || 'restored-frozen-target',
        mode: record.frozenTarget.mode || 'freeze-all',
      });
    }

    if (record.state === 'dead') {
      this.markRoleDead(battlefieldId, legionId, id);
      return;
    }

    const activeStates = new Set([
      'submitting', 'marching', 'accelerating', 'waiting_arrival',
      'ready', 'attacking', 'occupation_pending', 'attack_unknown',
    ]);
    const targetId = record.pendingAttack?.targetId || record.target?.buildingId || null;

    if (targetId && activeStates.has(record.state)) {
      this.claimTarget(battlefieldId, legionId, targetId);
      if (!group.currentTarget && record.target) {
        group.currentTarget = { ...record.target };
        group.captureState = record.state === 'occupation_pending' ? 'pending' : 'attacking';
      }
      if (record.state === 'occupation_pending') {
        this.markCapturePending(battlefieldId, legionId, targetId);
      }
    }

    if (targetId && (record.state === 'attack_unknown' || record.pendingAttack)) {
      this.markTargetVerificationPending(battlefieldId, legionId, targetId, {
        roleCodeId: id,
        reason: 'restored-attack-unknown',
        mode: 'freeze-all',
      });
    }
  }

  markTargetVerificationPending(battlefieldId, legionId, buildingId, { roleCodeId, reason = 'attack_unknown', mode = 'freeze-all' } = {}) {
    if (!buildingId) return;
    const group = this.getGroup(battlefieldId, legionId);
    group.pendingVerificationTargets.set(buildingId, {
      roleCodeId: String(roleCodeId ?? ''),
      reason,
      mode,
      at: Date.now(),
    });
  }

  clearTargetVerificationPending(battlefieldId, legionId, buildingId, roleCodeId = null) {
    if (!buildingId) return;
    const group = this.getGroup(battlefieldId, legionId);
    const entry = group.pendingVerificationTargets.get(buildingId);
    if (!entry) return;
    if (roleCodeId != null && entry.roleCodeId && entry.roleCodeId !== String(roleCodeId) && entry.mode === 'freeze-all') {
      return;
    }
    group.pendingVerificationTargets.delete(buildingId);
  }

  getTargetVerificationFreeze(battlefieldId, legionId, buildingId) {
    const group = this.getGroup(battlefieldId, legionId);
    return group.pendingVerificationTargets.get(buildingId) || null;
  }

  /**
   * 为同军团账号分配错峰偏移（例如 3 个号按 0ms / 2000ms / 4000ms 错开），避免同毫秒齐射。
   */
  getRoleStaggerMs(battlefieldId, legionId, roleCodeId, attackIntervalMs = 6000) {
    const group = this.getGroup(battlefieldId, legionId);
    const acc = group.accounts.get(String(roleCodeId));
    const activeCount = Math.max(1, group.accounts.size - group.deadRoles.size - group.failedRoles.size);
    if (!acc || activeCount <= 1) return 0;
    const step = Math.floor(attackIntervalMs / activeCount);
    return (acc.slotIndex % activeCount) * step;
  }

  /**
   * 申请目标级发攻许可（串行门闩 + 残血保护）：
   * - 同军团同一目标同一时刻只允许 1 个账号处于发攻临界区，防止并发齐射；
   * - 若已知目标剩余 HP <= 当前在途攻击数（例如 HP=1 且已有队友在发攻），拒绝并发溢出。
   */
  tryAcquireAttackPermit(battlefieldId, legionId, buildingId, roleCodeId, observedHp = null) {
    const group = this.getGroup(battlefieldId, legionId);
    if (group.occupiedTargets.some(item => item.buildingId === buildingId)) {
      return { granted: false, reason: 'already-occupied' };
    }
    if (group.currentTarget?.buildingId === buildingId && group.captureState === 'pending') {
      return { granted: false, reason: 'capture-pending' };
    }
    const freeze = group.pendingVerificationTargets.get(buildingId);
    if (freeze) {
      if (freeze.mode === 'freeze-all' || freeze.roleCodeId !== String(roleCodeId)) {
        return {
          granted: false,
          reason: freeze.mode === 'freeze-all' ? 'target-verification-pending' : 'teammate-settlement-unconfirmed',
          freeze,
        };
      }
    }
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
    if (inFlight.has(id)) return { granted: true, reason: 'already-held' };
    // 同一时刻仅允许 1 个账号进入发攻临界区，且绝不超过已知剩余 HP
    if (inFlight.size >= 1) {
      return { granted: false, reason: 'teammate-attacking', inFlightCount: inFlight.size };
    }
    if (effectiveHp != null && inFlight.size >= effectiveHp) {
      return { granted: false, reason: 'remaining-hp-reserved', inFlightCount: inFlight.size, effectiveHp };
    }
    inFlight.add(id);
    return { granted: true, reason: 'acquired' };
  }

  releaseAttackPermit(battlefieldId, legionId, buildingId, roleCodeId) {
    const group = this.getGroup(battlefieldId, legionId);
    const inFlight = group.inFlightAttacks.get(buildingId);
    if (!inFlight) return;
    inFlight.delete(String(roleCodeId));
    if (inFlight.size === 0) group.inFlightAttacks.delete(buildingId);
  }

  blockTarget(battlefieldId, legionId, buildingId) {
    const group = this.getGroup(battlefieldId, legionId);
    group.blockedTargets.add(buildingId);
    this.releaseTarget(battlefieldId, legionId, buildingId);
  }

  claimTarget(battlefieldId, legionId, buildingId) {
    const bf = this.getBattlefield(battlefieldId);
    const lKey = String(legionId);
    for (const [bId, claimants] of bf.targetClaims.entries()) {
      if (bId !== buildingId) {
        claimants.delete(lKey);
        if (claimants.size === 0) bf.targetClaims.delete(bId);
      }
    }
    if (!bf.targetClaims.has(buildingId)) bf.targetClaims.set(buildingId, new Set());
    bf.targetClaims.get(buildingId).add(lKey);
  }

  releaseTarget(battlefieldId, legionId, buildingId) {
    const bf = this.getBattlefield(battlefieldId);
    const lKey = String(legionId);
    const claimants = bf.targetClaims.get(buildingId);
    if (claimants) {
      claimants.delete(lKey);
      if (claimants.size === 0) bf.targetClaims.delete(bIdOr(buildingId));
    }
    const group = this.getGroup(battlefieldId, legionId);
    group.inFlightAttacks.delete(buildingId);
    group.pendingVerificationTargets.delete(buildingId);
    if (group.currentTarget?.buildingId === buildingId) {
      group.currentTarget = null;
      group.targetHp = null;
      group.targetMaxHp = null;
      group.captureState = 'idle';
    }
  }

  getConflictingLegions(battlefieldId, legionId, buildingId) {
    const bf = this.getBattlefield(battlefieldId);
    const lKey = String(legionId);
    const claimants = bf.targetClaims.get(buildingId);
    if (!claimants) return [];
    return [...claimants].filter(other => other !== lKey).map(Number);
  }

  /**
   * 为军团选择目标：
   * - 优先复用本军团当前仍合法、HP > 0 且无他团驻守的集火目标；
   * - 否则按动态地图 BFS 规划候选，跳过他团驻守的中立据点与跨军团冲突目标。
   */
  selectTarget({ battlefieldId, legionId, role, snapshot, excluded = [] }) {
    const group = this.getGroup(battlefieldId, legionId);
    const denied = new Set([...excluded, ...group.blockedTargets]);
    const buildingData = snapshot?.buildingData || {};

    if (group.currentTarget && group.captureState !== 'pending' && group.captureState !== 'occupied') {
      const existingId = group.currentTarget.buildingId;
      if (!denied.has(existingId)) {
        const bState = readBuildingState(snapshot, existingId);
        const tileForCheck = bState.exists
          ? { id: existingId, type: bState.type, belongsLegionId: bState.belongsLegionId, liveConfirmed: true }
          : null;
        const legal = saltTestTargetLegal(tileForCheck, legionId) && bState.hP != null && bState.hP > 0;
        const freeze = group.pendingVerificationTargets.get(existingId);
        const occupancy = legal
          ? inspectBuildingOccupancy(existingId, legionId, snapshot, this.occupancyOptions)
          : { blocked: true, reason: 'target-no-longer-legal' };
        const crossConflict = bState.isNeutral ? this.getConflictingLegions(battlefieldId, legionId, existingId) : [];

        if (legal && !freeze && !occupancy.blocked && crossConflict.length === 0) {
          group.targetHp = bState.hP;
          group.targetMaxHp = bState.maxHP;
          return {
            target: { ...group.currentTarget, hP: bState.hP, maxHP: bState.maxHP },
            reusedGroupTarget: true,
            blockedCandidates: [],
            crossLegionConflicts: [],
          };
        }
        if (!freeze) this.releaseTarget(battlefieldId, legionId, existingId);
      }
    }

    const plan = saltTestNavigationPlan(role, buildingData, [...denied], snapshot);
    const blockedCandidates = [];
    const crossLegionConflicts = [];

    for (const candidate of plan.candidates) {
      const bState = readBuildingState(snapshot, candidate.buildingId);
      if (bState.hP == null) {
        blockedCandidates.push({ buildingId: candidate.buildingId, reason: 'building-hp-missing' });
        continue;
      }
      if (bState.hP === 0) {
        blockedCandidates.push({ buildingId: candidate.buildingId, reason: 'hp-already-zero' });
        continue;
      }
      const occupancy = inspectBuildingOccupancy(candidate.buildingId, legionId, snapshot, this.occupancyOptions);
      if (occupancy.blocked) {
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
      this.claimTarget(battlefieldId, legionId, selected.buildingId);
      this.diagnostic?.record('occupation.target.selected', {
        battlefieldId: String(battlefieldId),
        legionID: Number(legionId),
        buildingId: selected.buildingId,
        buildingType: bState.type,
        hP: bState.hP,
        maxHP: bState.maxHP,
        belongsLegionId: bState.belongsLegionId,
        distance: selected.distance,
        path: selected.path,
      });
      return {
        target: selected,
        reusedGroupTarget: false,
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

  markCapturePending(battlefieldId, legionId, buildingId) {
    const group = this.getGroup(battlefieldId, legionId);
    if (group.currentTarget?.buildingId === buildingId) {
      group.targetHp = 0;
      group.captureState = 'pending';
    }
  }

  markCaptureConfirmed(battlefieldId, legionId, buildingId, details = {}) {
    const group = this.getGroup(battlefieldId, legionId);
    if (!group.occupiedTargets.some(item => item.buildingId === buildingId)) {
      group.occupiedTargets.push({ buildingId, ...details });
    }
    this.releaseTarget(battlefieldId, legionId, buildingId);
  }

  isTargetStoppedForGroup(battlefieldId, legionId, buildingId) {
    const group = this.getGroup(battlefieldId, legionId);
    if (group.occupiedTargets.some(item => item.buildingId === buildingId)) return 'occupied';
    if (group.currentTarget?.buildingId === buildingId && group.captureState === 'pending') return 'pending';
    const freeze = group.pendingVerificationTargets.get(buildingId);
    if (freeze?.mode === 'freeze-all') return 'verification_pending';
    return null;
  }

  markRoleDead(battlefieldId, legionId, roleCodeId) {
    const group = this.getGroup(battlefieldId, legionId);
    group.deadRoles.add(String(roleCodeId));
    for (const set of group.inFlightAttacks.values()) set.delete(String(roleCodeId));
    const acc = group.accounts.get(String(roleCodeId));
    if (acc) acc.state = 'dead';
  }

  markRoleFailed(battlefieldId, legionId, roleCodeId) {
    const group = this.getGroup(battlefieldId, legionId);
    group.failedRoles.add(String(roleCodeId));
    for (const set of group.inFlightAttacks.values()) set.delete(String(roleCodeId));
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
          pendingVerificationTargets: [...group.pendingVerificationTargets.keys()],
          deadRoles: [...group.deadRoles],
          failedRoles: [...group.failedRoles],
        };
      }
    }
    return summary;
  }
}

function bIdOr(id) {
  return id;
}
