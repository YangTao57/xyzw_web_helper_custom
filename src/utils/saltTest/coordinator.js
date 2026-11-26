import {
  inspectBuildingOccupancy,
  navigationPlan,
  originEvidence,
  readBuildingState,
  targetLegal,
} from './model.js';

// SALT_TEST_V1_20261126

export function legionGroupKey(battlefieldId, legionId) {
  return `${String(battlefieldId)}:${String(legionId)}`;
}

/**
 * 多军团协调器：
 * 1. 按 battlefieldId + legionID 严格隔离不同俱乐部的账号、目标、HP、攻击次数与占领记录；
 * 2. 同一军团内优先集中攻击同一个目标，HP 归零/确认占领后统一进入下一个目标；
 * 3. 同战场跨军团维护目标占用表，检测并避让不同军团对同一中立据点的冲突。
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
        accounts: new Map(), // roleCodeId -> { tokenId, state }
        currentTarget: null,
        targetHp: null,
        targetMaxHp: null,
        captureState: 'idle', // idle | attacking | pending | occupied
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
    group.accounts.set(String(roleCodeId), {
      tokenId,
      roleCodeId: String(roleCodeId),
      state: role?.state ?? 'unknown',
    });
    if (!group.strongholdId && role && snapshot?.buildingData) {
      const origin = originEvidence(role, snapshot.buildingData, snapshot);
      group.strongholdId = origin.ownStrongholds?.[0]
        || origin.reported?.find(r => r.valueValid)?.strongholdId
        || null;
    }
    return group;
  }

  claimTarget(battlefieldId, legionId, buildingId) {
    const bf = this.getBattlefield(battlefieldId);
    const lKey = String(legionId);
    // 释放本军团之前认领的其他目标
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
      if (claimants.size === 0) bf.targetClaims.delete(buildingId);
    }
    const group = this.getGroup(battlefieldId, legionId);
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

    // 1. 若本军团已有集火目标且仍可攻击，直接复用实现军团内协作
    if (group.currentTarget && group.captureState !== 'pending' && group.captureState !== 'occupied') {
      const existingId = group.currentTarget.buildingId;
      if (!denied.has(existingId)) {
        const bState = readBuildingState(snapshot, existingId);
        const tileForCheck = bState.exists
          ? { id: existingId, type: bState.type, belongsLegionId: bState.belongsLegionId, liveConfirmed: true }
          : null;
        const legal = targetLegal(tileForCheck, legionId) && (bState.hP == null || bState.hP > 0);
        const occupancy = legal
          ? inspectBuildingOccupancy(existingId, legionId, snapshot, this.occupancyOptions)
          : { blocked: true, reason: 'target-no-longer-legal' };
        const crossConflict = bState.isNeutral ? this.getConflictingLegions(battlefieldId, legionId, existingId) : [];

        if (legal && !occupancy.blocked && crossConflict.length === 0) {
          group.targetHp = bState.hP;
          group.targetMaxHp = bState.maxHP;
          return {
            target: { ...group.currentTarget, hP: bState.hP, maxHP: bState.maxHP },
            reusedGroupTarget: true,
            blockedCandidates: [],
            crossLegionConflicts: [],
          };
        }
        // 目标已失效/受阻/发生冲突，释放本军团旧目标
        this.releaseTarget(battlefieldId, legionId, existingId);
      }
    }

    // 2. 通过动态地图 BFS 生成候选据点并逐个核验驻守与跨军团冲突
    const plan = navigationPlan(role, buildingData, [...denied], snapshot);
    const blockedCandidates = [];
    const crossLegionConflicts = [];

    for (const candidate of plan.candidates) {
      const bState = readBuildingState(snapshot, candidate.buildingId);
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
    return null;
  }

  markRoleDead(battlefieldId, legionId, roleCodeId) {
    const group = this.getGroup(battlefieldId, legionId);
    group.deadRoles.add(String(roleCodeId));
    const acc = group.accounts.get(String(roleCodeId));
    if (acc) acc.state = 'dead';
  }

  markRoleFailed(battlefieldId, legionId, roleCodeId) {
    const group = this.getGroup(battlefieldId, legionId);
    group.failedRoles.add(String(roleCodeId));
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
          deadRoles: [...group.deadRoles],
          failedRoles: [...group.failedRoles],
        };
      }
    }
    return summary;
  }
}
