import { abortError, wait } from '../saltField/runner.js';
import {
  ACCELERATED_MARCH_CHECK_MS,
  ATTACK_INTERVAL_MS,
  MAX_ATTEMPTS,
  MIN_MARCH_MS,
  MIN_RULE_ATTACK_INTERVAL_MS,
  NAVIGATION_VERSION,
  TEAM,
  arrived,
  computeAttackCooldownMs,
  counters,
  detectRoleDeath,
  inspectBuildingOccupancy,
  readBuildingState,
  samePosition,
  targetLegal,
} from './model.js';
import { tryAccelerateMarch } from './accelerator.js';
import { SaltTestCoordinator } from './coordinator.js';

// SALT_TEST_V1_20261126
export { abortError, wait };

export class SaltTestRunner {
  constructor({
    tokenId,
    records,
    connect,
    signal,
    coordinator = null,
    onUpdate = () => {},
    now = Date.now,
    sleep = wait,
    diagnostic = null,
    attackIntervalMs = ATTACK_INTERVAL_MS,
    enableAcceleration = true,
    maxTargets = 5,
    maxRoundsPerTarget = 120,
    arrivalPollTimeoutMs = 60000,
    captureConfirmTimeoutMs = 20000,
    occupancyOptions = {},
  }) {
    Object.assign(this, {
      tokenId,
      records,
      connect,
      signal,
      coordinator: coordinator || new SaltTestCoordinator({ occupancyOptions, diagnostic }),
      onUpdate,
      now,
      sleep,
      diagnostic,
      attackIntervalMs: Math.max(MIN_RULE_ATTACK_INTERVAL_MS, Number(attackIntervalMs) || ATTACK_INTERVAL_MS),
      enableAcceleration,
      maxTargets: Math.max(1, Number(maxTargets) || 1),
      maxRoundsPerTarget: Math.max(1, Number(maxRoundsPerTarget) || 120),
      arrivalPollTimeoutMs,
      captureConfirmTimeoutMs,
      occupancyOptions,
    });
    this.record = null;
    this.entryFailures = 0;
    this.lastObservedState = null;
  }

  check() {
    if (this.signal.aborted) throw abortError();
  }

  save(changes) {
    Object.assign(this.record, changes, { updatedAt: this.now() });
    this.records.save(this.record);
    this.onUpdate({ ...this.record });
    this.diagnostic?.record('record.updated', { record: this.record });
  }

  observeRoleState(role, context = '') {
    const nextState = role?.state ?? null;
    if (nextState !== this.lastObservedState) {
      this.diagnostic?.record('role.state.changed', {
        battlefieldId: this.record?.battlefieldId ?? null,
        roleCodeId: this.record?.roleCodeId ?? null,
        legionID: role?.legionID ?? this.record?.legionId ?? null,
        from: this.lastObservedState,
        to: nextState,
        context,
        position: role?.position ?? null,
        aB: role?.aB ?? null,
        d: role?.d ?? null,
      });
      this.lastObservedState = nextState;
    }
  }

  async open() {
    this.check();
    const session = await this.connect(this.tokenId, this.signal);
    try {
      this.check();
      if (
        this.record
        && (String(this.record.battlefieldId) !== String(session.battlefieldId)
          || this.record.roleCodeId !== session.roleCodeId)
      ) {
        throw new Error('战场或角色身份已变化，停止盐场测试');
      }
      const existing = this.records.get(session.battlefieldId, session.roleCodeId);
      this.record = existing || this.record || {
        tokenId: this.tokenId,
        battlefieldId: session.battlefieldId,
        roleCodeId: session.roleCodeId,
        legionId: session.role?.legionID ?? null,
        state: 'pending',
        attempts: 1 + this.entryFailures,
        excluded: [],
        blockedTargets: [],
        occupiedTargets: [],
        attackRound: 0,
        attackHistory: [],
        lastAttackRequestAt: 0,
        lastAttackAcceptedAt: 0,
        lastAttackSettledAt: 0,
        nextAllowedAttackAt: 0,
        pendingAttack: null,
        createdAt: this.now(),
        navigationVersion: NAVIGATION_VERSION,
      };
      this.record.tokenId = this.tokenId;
      if (session.role?.legionID != null) this.record.legionId = Number(session.role.legionID);
      this.save({});
      if (this.record.legionId != null) {
        this.coordinator.registerRole({
          battlefieldId: session.battlefieldId,
          legionId: this.record.legionId,
          roleCodeId: session.roleCodeId,
          tokenId: this.tokenId,
          role: session.role,
          snapshot: session.snapshot,
        });
      }
      return session;
    } catch (error) {
      session.close();
      throw error;
    }
  }

  async fresh(session) {
    this.check();
    const role = await session.refresh();
    this.observeRoleState(role, 'refresh');
    return role;
  }

  /**
   * 核查角色是否死亡；若首次检测到无 d 增长的 over，则二次刷新复核，避免误把普通 over 当死亡。
   */
  async checkRoleDeath(session, role, baseline = null) {
    const first = detectRoleDeath(role, baseline, session.snapshot);
    if (first.isDead) {
      return this.confirmDeath(session, first);
    }
    if (first.candidateOver) {
      await this.sleep(1000, this.signal);
      const role2 = await this.fresh(session);
      const second = detectRoleDeath(role2, baseline, session.snapshot);
      if (second.isDead) {
        return this.confirmDeath(session, second);
      }
      return { dead: false, role: role2, detection: second };
    }
    return { dead: false, role, detection: first };
  }

  confirmDeath(session, detection) {
    const deadAt = this.now();
    this.save({
      state: 'dead',
      deadAt,
      deathEvidence: detection,
      pendingAttack: null,
      error: `角色已死亡（${detection.reason}），已立即停止该账号后续操作`,
    });
    if (this.record.legionId != null) {
      this.coordinator.markRoleDead(session.battlefieldId, this.record.legionId, session.roleCodeId);
    }
    this.diagnostic?.record('role.dead.detected', {
      battlefieldId: session.battlefieldId,
      roleCodeId: session.roleCodeId,
      legionID: this.record.legionId,
      deadAt,
      reason: detection.reason,
      evidence: detection.evidence,
    });
    this.diagnostic?.record('role.operation.stopped', {
      battlefieldId: session.battlefieldId,
      roleCodeId: session.roleCodeId,
      legionID: this.record.legionId,
      reason: 'role-dead',
      deadAt,
    });
    return { dead: true, detection };
  }

  async waitUntil(session, predicate, durationMs, event = null) {
    const end = this.now() + durationMs;
    do {
      const role = await this.fresh(session);
      const deathCheck = await this.checkRoleDeath(session, role, this.record.deathBaseline || null);
      if (deathCheck.dead) return { dead: true, role: deathCheck.role || role };
      const current = deathCheck.role || role;
      const ready = predicate(current);
      if (event) {
        this.diagnostic?.record(event, {
          battlefieldId: session.battlefieldId,
          roleCodeId: session.roleCodeId,
          legionID: this.record.legionId,
          target: this.record.target,
          roleState: current?.state,
          position: current?.position,
          ready,
          elapsedSinceMarchMs: this.now() - (this.record.marchStartedAt || this.now()),
        });
      }
      if (ready) {
        if (event === 'march.arrival.check') {
          this.diagnostic?.record('march.arrival.confirmed', {
            battlefieldId: session.battlefieldId,
            roleCodeId: session.roleCodeId,
            legionID: this.record.legionId,
            target: this.record.target,
            arrivedAt: this.now(),
            position: current?.position,
          });
        }
        return { dead: false, role: current };
      }
      await this.sleep(1500, this.signal);
    } while (this.now() < end);
    if (event) {
      this.diagnostic?.record(`${event.replace(/\.check$/, '')}.timeout`, {
        battlefieldId: session.battlefieldId,
        roleCodeId: session.roleCodeId,
        legionID: this.record.legionId,
        target: this.record.target,
        durationMs,
      });
    }
    throw new Error(event ? '等待行军到达超时；尚未确认目标坐标，未发送攻击' : '等待服务器角色状态超时');
  }

  async ensureTeamReady(session, role) {
    if (this.record.teamReady) return role;
    if (this.record.teamIntentAt && !this.record.teamApplied) {
      throw Object.assign(new Error('布阵响应不明，停止重复部署；请在游戏内核对'), { uncertain: true });
    }
    if (!role || !['watching', 'idle'].includes(role.state)) {
      throw new Error(`角色当前状态(${role?.state ?? '未知'})不可部署`);
    }
    this.save({ state: 'preparing', teamIntentAt: this.now() });
    this.check();
    try {
      if (!this.record.teamSelected) {
        await session.send('war_teamsetbattleteam', { battleTeam: TEAM });
        this.save({ teamSelected: true });
        this.check();
        await this.sleep(800, this.signal);
      }
      if (!this.record.teamApplied) {
        await session.send('war_setbattleteam', { battleTeam: TEAM });
        this.save({ teamApplied: true });
      }
    } catch (error) {
      if (error.serverRejected) this.save({ teamIntentAt: null });
      throw error;
    }
    const waited = await this.waitUntil(session, r => r?.state === 'idle' && Boolean(r.position), 15000);
    if (waited.dead) return null;
    this.save({ teamReady: true, deathBaseline: counters(waited.role) });
    return waited.role;
  }

  async prepareAndMarch(session) {
    if (this.record.state === 'dead') return { done: true, reason: 'dead' };
    let role = await this.fresh(session);
    const deathCheck = await this.checkRoleDeath(session, role, this.record.deathBaseline || null);
    if (deathCheck.dead) return { done: true, reason: 'dead' };
    role = deathCheck.role;
    if (!this.record.deathBaseline) this.save({ deathBaseline: counters(role) });

    // 若已有未决攻击或已确认行军，直接进入后续核验阶段
    if (this.record.pendingAttack) return { done: false, readyForOccupy: true };
    if (this.record.marchIntentAt) {
      if (arrived(role, this.record.target)) {
        this.save({
          state: 'ready',
          marchStartedAt: this.record.marchStartedAt || this.now(),
          marchAccepted: true,
        });
        return { done: false, readyForOccupy: true };
      }
      if (role?.state === 'march') {
        this.save({
          state: 'waiting_arrival',
          marchStartedAt: this.record.marchStartedAt || this.now(),
          marchAccepted: true,
        });
        return { done: false, readyForOccupy: true };
      }
      throw Object.assign(new Error('此前行军提交结果不明；没有可证明未执行的证据，停止重发'), { uncertain: true });
    }

    role = await this.ensureTeamReady(session, role);
    if (!role || this.record.state === 'dead') return { done: true, reason: 'dead' };
    if (role.state !== 'idle') throw new Error('角色尚未空闲，未提交行军');

    // 选择目标（受多军团协调器与中立据点驻守规则约束）
    this.save({ state: 'targeting', target: null, error: null });
    const selection = this.coordinator.selectTarget({
      battlefieldId: session.battlefieldId,
      legionId: this.record.legionId,
      role,
      snapshot: session.snapshot,
      excluded: this.record.excluded,
    });

    if (!selection.target) {
      const hasBlocked = selection.blockedCandidates.length > 0 || selection.crossLegionConflicts.length > 0;
      const reason = hasBlocked
        ? `全部候选据点均被其他俱乐部驻守、无法核验或跨军团冲突（已拦截 ${selection.blockedCandidates.length + selection.crossLegionConflicts.length} 个）`
        : '未找到动态地图确认且合法的可达目标据点';
      this.save({ state: hasBlocked ? 'blocked' : 'failed', error: reason });
      return { done: true, reason: hasBlocked ? 'blocked' : 'no-target' };
    }

    const target = selection.target;
    // 若角色已经位于目标坐标且空闲，直接进入攻击阶段
    if (arrived(role, target)) {
      this.save({
        target,
        state: 'ready',
        marchIntentAt: this.now(),
        marchStartedAt: this.now(),
        marchAccepted: true,
        marchWaitMs: 0,
        accelerationAttempted: false,
        accelerationIntentAt: null,
        accelerationSucceeded: false,
      });
      return { done: false, readyForOccupy: true };
    }

    // 持久化行军意图后再发送 war_startmarch
    this.save({
      target,
      state: 'submitting',
      marchIntentAt: this.now(),
      marchAccepted: false,
      marchId: null,
      accelerationIntentAt: null,
      accelerationAttempted: false,
      accelerationSucceeded: false,
      marchWaitMs: MIN_MARCH_MS,
      error: null,
    });
    this.diagnostic?.record('march.intent.saved', {
      battlefieldId: session.battlefieldId,
      roleCodeId: session.roleCodeId,
      legionID: this.record.legionId,
      target,
      marchIntentAt: this.record.marchIntentAt,
    });

    this.check();
    let marchResp;
    try {
      marchResp = await session.send('war_startmarch', { target: { x: target.x, y: target.y } });
      this.save({ state: 'marching', marchStartedAt: this.now(), marchAccepted: true });
      this.diagnostic?.record('march.accepted', {
        battlefieldId: session.battlefieldId,
        roleCodeId: session.roleCodeId,
        legionID: this.record.legionId,
        target,
        marchStartedAt: this.record.marchStartedAt,
        responseKeys: Object.keys(marchResp || {}),
      });
    } catch (error) {
      if (error.serverRejected) {
        this.coordinator.releaseTarget(session.battlefieldId, this.record.legionId, target.buildingId);
        this.save({
          state: 'targeting',
          target: null,
          marchIntentAt: null,
          marchStartedAt: null,
          marchAccepted: false,
          excluded: [...new Set([...this.record.excluded, target.buildingId])],
          error: error.message,
        });
      }
      throw error;
    }

    // 读取最新行军状态并按规则决定是否加速一次
    await this.fresh(session).catch(() => null);
    await tryAccelerateMarch({
      session,
      record: this.record,
      save: patch => this.save(patch),
      now: this.now,
      diagnostic: this.diagnostic,
      startMarchResponse: marchResp,
      enableAcceleration: this.enableAcceleration,
    });

    if (this.record.state !== 'waiting_arrival') {
      this.save({ state: 'waiting_arrival' });
    }
    return { done: false, readyForOccupy: true };
  }

  /**
   * 核验上次未决攻击（超时/断线/刷新后回查），禁止盲目重发。
   */
  async reconcilePendingAttack(session) {
    const pending = this.record.pendingAttack;
    if (!pending) return { resolved: true };

    const role = await this.fresh(session);
    const deathCheck = await this.checkRoleDeath(session, role, { d: pending.dBefore });
    if (deathCheck.dead) return { resolved: true, dead: true };

    const currentRole = deathCheck.role;
    const afterCounters = counters(currentRole);
    const bState = readBuildingState(session.snapshot, pending.targetId);

    const aBChanged = pending.aBBefore != null && afterCounters.aB != null && afterCounters.aB > pending.aBBefore;
    const hpChanged = pending.hpBefore != null && bState.hP != null && bState.hP < pending.hpBefore;
    const captured = bState.belongsLegionId === this.record.legionId;

    if (aBChanged || hpChanged || captured) {
      const entry = {
        round: pending.round,
        targetId: pending.targetId,
        hpBefore: pending.hpBefore,
        hpAfter: bState.hP,
        aBBefore: pending.aBBefore,
        aBAfter: afterCounters.aB,
        dBefore: pending.dBefore,
        dAfter: afterCounters.d,
        requestAt: pending.requestAt,
        settledAt: this.now(),
        reconciled: true,
      };
      this.save({
        pendingAttack: null,
        lastAttackSettledAt: entry.settledAt,
        state: bState.hP === 0 ? 'occupation_pending' : 'ready',
        attackHistory: [...(this.record.attackHistory || []), entry],
        error: null,
      });
      this.diagnostic?.record('occupation.attack.settlement', {
        battlefieldId: session.battlefieldId,
        roleCodeId: session.roleCodeId,
        legionID: this.record.legionId,
        ...entry,
      });
      return { resolved: true, hpAfter: bState.hP, captured };
    }

    // 仍无法证实上次攻击是否已执行：保持 attack_unknown，禁止盲目重发
    this.save({
      state: 'attack_unknown',
      error: '上次攻击结果仍不明，已停止继续攻击（禁止盲目重发）',
    });
    return { resolved: false };
  }

  /**
   * HP 归零后进入占领待确认流程：刷新地图核验 belongsLegionId 变化，期间绝不发送攻击。
   */
  async confirmOccupation(session, buildingId, previousOwner) {
    this.coordinator.markCapturePending(session.battlefieldId, this.record.legionId, buildingId);
    this.save({ state: 'occupation_pending', error: null });
    this.diagnostic?.record('occupation.capture.pending', {
      battlefieldId: session.battlefieldId,
      roleCodeId: session.roleCodeId,
      legionID: this.record.legionId,
      buildingId,
      previousOwner,
    });

    const end = this.now() + this.captureConfirmTimeoutMs;
    let lastBuilding = readBuildingState(session.snapshot, buildingId);
    let lastProtectTime = lastBuilding.protectTime;

    do {
      await this.fresh(session);
      lastBuilding = readBuildingState(session.snapshot, buildingId);
      if (lastBuilding.protectTime !== lastProtectTime) {
        this.diagnostic?.record('occupation.protection.changed', {
          battlefieldId: session.battlefieldId,
          legionID: this.record.legionId,
          buildingId,
          from: lastProtectTime,
          to: lastBuilding.protectTime,
        });
        lastProtectTime = lastBuilding.protectTime;
      }
      if (lastBuilding.belongsLegionId === this.record.legionId) {
        const capturedAt = this.now();
        const captureInfo = {
          buildingId,
          legionId: this.record.legionId,
          previousOwner,
          newOwner: lastBuilding.belongsLegionId,
          capturedAt,
          seizeTime: lastBuilding.seizeTime,
          protectTime: lastBuilding.protectTime,
          roleCodeId: session.roleCodeId,
        };
        this.coordinator.markCaptureConfirmed(session.battlefieldId, this.record.legionId, buildingId, captureInfo);
        this.save({
          state: 'occupied',
          occupiedTargets: [...(this.record.occupiedTargets || []), captureInfo],
          target: null,
          marchIntentAt: null,
          marchStartedAt: null,
          marchAccepted: false,
          marchId: null,
          accelerationIntentAt: null,
          accelerationAttempted: false,
          accelerationSucceeded: false,
          error: null,
        });
        this.diagnostic?.record('occupation.capture.confirmed', captureInfo);
        return { confirmed: true, captureInfo };
      }
      if (lastBuilding.belongsLegionId != null && lastBuilding.belongsLegionId !== -1 && lastBuilding.belongsLegionId !== this.record.legionId) {
        this.coordinator.releaseTarget(session.battlefieldId, this.record.legionId, buildingId);
        this.save({
          state: 'blocked',
          error: `据点 ${buildingId} 已被其他军团(${lastBuilding.belongsLegionId})占领`,
        });
        this.diagnostic?.record('occupation.capture.failed', {
          battlefieldId: session.battlefieldId,
          legionID: this.record.legionId,
          buildingId,
          reason: 'captured-by-other-legion',
          actualOwner: lastBuilding.belongsLegionId,
        });
        return { confirmed: false, reason: 'captured-by-other-legion' };
      }
      await this.sleep(1500, this.signal);
    } while (this.now() < end);

    // HP 已归零但归属尚未更新：保持 occupation_pending，绝不继续发送攻击
    this.save({
      state: 'occupation_pending',
      error: `据点 ${buildingId} HP 已归零但归属尚未更新，已停止攻击等待确认`,
    });
    this.diagnostic?.record('occupation.capture.failed', {
      battlefieldId: session.battlefieldId,
      legionID: this.record.legionId,
      buildingId,
      reason: 'owner-update-timeout',
      hP: lastBuilding.hP,
      belongsLegionId: lastBuilding.belongsLegionId,
    });
    return { confirmed: false, reason: 'owner-update-timeout' };
  }

  /**
   * 到达核验 + 连续攻击与自动占领循环。
   */
  async occupyTarget(session) {
    if (this.record.state === 'dead') return { status: 'dead' };

    // 1. 优先核验遗留的未决攻击
    if (this.record.pendingAttack) {
      const rec = await this.reconcilePendingAttack(session);
      if (rec.dead) return { status: 'dead' };
      if (!rec.resolved) return { status: 'attack_unknown' };
      if (rec.hpAfter === 0) {
        const res = await this.confirmOccupation(session, this.record.target?.buildingId, -1);
        return { status: res.confirmed ? 'occupied' : 'occupation_pending' };
      }
    }

    if (!this.record.target || !this.record.marchAccepted) {
      throw new Error('缺少已确认的行军目标，无法开始攻击');
    }

    const targetId = this.record.target.buildingId;
    const waitMs = this.record.marchWaitMs ?? (this.record.accelerationSucceeded ? ACCELERATED_MARCH_CHECK_MS : MIN_MARCH_MS);
    const remainingWait = (this.record.marchStartedAt || 0) + waitMs - this.now();
    if (remainingWait > 0) {
      await this.sleep(remainingWait, this.signal);
    }

    // 2. 必须通过真实坐标与 state=idle 核验到达（60s/120s 仅是检查时间点）
    const arrival = await this.waitUntil(
      session,
      r => arrived(r, this.record.target),
      this.arrivalPollTimeoutMs,
      'march.arrival.check',
    );
    if (arrival.dead) return { status: 'dead' };

    this.save({ state: 'ready', error: null });

    // 3. 连续攻击状态机循环
    let roundsOnThisTarget = 0;
    while (roundsOnThisTarget < this.maxRoundsPerTarget) {
      this.check();

      // 检查同军团其他账号是否已将该据点打到 HP=0 或已占领
      const groupStop = this.coordinator.isTargetStoppedForGroup(session.battlefieldId, this.record.legionId, targetId);
      if (groupStop === 'occupied') {
        this.save({ state: 'occupied', target: null, marchIntentAt: null, marchStartedAt: null, marchAccepted: false });
        return { status: 'occupied' };
      }
      if (groupStop === 'pending') {
        this.save({ state: 'occupation_pending' });
        return { status: 'occupation_pending' };
      }

      const role = await this.fresh(session);
      const deathCheck = await this.checkRoleDeath(session, role, this.record.deathBaseline || null);
      if (deathCheck.dead) return { status: 'dead' };
      const currentRole = deathCheck.role;

      if (!arrived(currentRole, this.record.target)) {
        throw new Error(`角色状态(${currentRole?.state})或坐标已不在目标 ${targetId}，停止攻击`);
      }

      // 检查目标据点实时状态与 HP
      const bBefore = readBuildingState(session.snapshot, targetId);
      if (bBefore.belongsLegionId === this.record.legionId) {
        const res = await this.confirmOccupation(session, targetId, this.record.target.belongsLegionId);
        return { status: res.confirmed ? 'occupied' : 'occupation_pending' };
      }
      const tileForCheck = bBefore.exists
        ? { id: targetId, type: bBefore.type, belongsLegionId: bBefore.belongsLegionId, liveConfirmed: true }
        : null;
      if (!targetLegal(tileForCheck, this.record.legionId)) {
        this.coordinator.releaseTarget(session.battlefieldId, this.record.legionId, targetId);
        this.save({ state: 'blocked', error: `目标 ${targetId} 已不满足合法攻击条件` });
        return { status: 'blocked' };
      }
      if (bBefore.hP === 0) {
        const res = await this.confirmOccupation(session, targetId, bBefore.belongsLegionId);
        return { status: res.confirmed ? 'occupied' : 'occupation_pending' };
      }

      // 每次攻击前检查中立据点驻守玩家（其他俱乐部玩家存在或不可核验则禁止攻击）
      const occupancy = inspectBuildingOccupancy(targetId, this.record.legionId, session.snapshot, this.occupancyOptions);
      if (occupancy.blocked) {
        this.save({
          state: 'blocked',
          blockedTargets: [...new Set([...(this.record.blockedTargets || []), targetId])],
          error: `中立据点 ${targetId} 禁止攻击（${occupancy.reason}）`,
        });
        this.diagnostic?.record('occupation.target.blocked', {
          battlefieldId: session.battlefieldId,
          roleCodeId: session.roleCodeId,
          legionID: this.record.legionId,
          buildingId: targetId,
          buildingType: bBefore.type,
          hP: bBefore.hP,
          belongsLegionId: bBefore.belongsLegionId,
          reason: occupancy.reason,
          otherLegions: occupancy.otherLegions,
          evidence: occupancy.evidence,
        });
        return { status: 'blocked' };
      }

      // 遵守跨刷新持久化攻击冷却（默认 6s，硬下限 5s）
      const cooldownMs = computeAttackCooldownMs(this.record, this.now(), this.attackIntervalMs);
      if (cooldownMs > 0) {
        this.diagnostic?.record('occupation.attack.cooldown', {
          battlefieldId: session.battlefieldId,
          roleCodeId: session.roleCodeId,
          legionID: this.record.legionId,
          buildingId: targetId,
          waitMs: cooldownMs,
          lastAttackRequestAt: this.record.lastAttackRequestAt,
          nextAllowedAttackAt: this.record.nextAllowedAttackAt,
        });
        await this.sleep(cooldownMs, this.signal);
        // 冷却等待后再次检查，防止等待期间同军团已打穿或角色已死亡
        continue;
      }

      // 先持久化攻击意图，再发送 war_startattackbuilding
      const beforeCounters = counters(currentRole);
      const round = (this.record.attackRound || 0) + 1;
      const requestAt = this.now();
      const prevAttackAt = Math.max(this.record.lastAttackRequestAt || 0, this.record.lastAttackAcceptedAt || 0);
      const intervalSincePrevMs = prevAttackAt > 0 ? requestAt - prevAttackAt : null;

      // 守卫：绝不允许因定时器误差使两次有效攻击间隔 < 5000ms
      if (intervalSincePrevMs != null && intervalSincePrevMs < MIN_RULE_ATTACK_INTERVAL_MS) {
        await this.sleep(MIN_RULE_ATTACK_INTERVAL_MS - intervalSincePrevMs, this.signal);
        continue;
      }

      const pendingAttack = {
        round,
        targetId,
        hpBefore: bBefore.hP,
        maxHP: bBefore.maxHP,
        aBBefore: beforeCounters.aB ?? null,
        dBefore: beforeCounters.d ?? null,
        requestAt,
      };
      this.save({
        state: 'attacking',
        attackRound: round,
        lastAttackRequestAt: requestAt,
        nextAllowedAttackAt: requestAt + this.attackIntervalMs,
        pendingAttack,
        error: null,
      });
      this.diagnostic?.record('occupation.attack.start', {
        battlefieldId: session.battlefieldId,
        roleCodeId: session.roleCodeId,
        legionID: this.record.legionId,
        buildingId: targetId,
        round,
        hpBefore: bBefore.hP,
        lastAttackAt: prevAttackAt || null,
        intervalMs: intervalSincePrevMs,
      });

      let acceptedResp;
      try {
        this.check();
        acceptedResp = await session.send('war_startattackbuilding', { buildingId: targetId });
        const acceptedAt = this.now();
        this.save({
          lastAttackAcceptedAt: acceptedAt,
          nextAllowedAttackAt: Math.max(this.record.nextAllowedAttackAt || 0, acceptedAt + this.attackIntervalMs),
        });
        this.diagnostic?.record('occupation.attack.accepted', {
          battlefieldId: session.battlefieldId,
          roleCodeId: session.roleCodeId,
          legionID: this.record.legionId,
          buildingId: targetId,
          round,
          requestSeq: session.lastSeq ?? null,
          acceptedAt,
          responseKeys: Object.keys(acceptedResp || {}),
        });
      } catch (error) {
        if (error.serverRejected) {
          this.save({
            state: 'ready',
            pendingAttack: null,
            error: `第 ${round} 轮攻击被服务器拒绝（错误码 ${error.code ?? '?'}）：${error.message}`,
          });
          this.diagnostic?.record('occupation.attack.rejected', {
            battlefieldId: session.battlefieldId,
            roleCodeId: session.roleCodeId,
            legionID: this.record.legionId,
            buildingId: targetId,
            round,
            code: error.code ?? null,
            message: error.message,
            serverResponse: error.serverResponse ?? null,
          });
          return { status: 'rejected', error };
        }
        // 超时/断线/响应不明：保留 pendingAttack，绝不盲目重发，先回查结果
        this.save({
          state: 'attack_unknown',
          error: `第 ${round} 轮攻击响应不明，禁止重发：${error.message}`,
        });
        this.diagnostic?.record('occupation.attack.unknown', {
          battlefieldId: session.battlefieldId,
          roleCodeId: session.roleCodeId,
          legionID: this.record.legionId,
          buildingId: targetId,
          round,
          message: error.message,
          requiresVerification: true,
        });
        return { status: 'attack_unknown', error };
      }

      // 攻击被接受后刷新战场地图，读取真实 HP 变化与角色状态
      const afterRole = await this.fresh(session);
      const afterCounters = counters(afterRole);
      const bAfter = readBuildingState(session.snapshot, targetId);
      const settledAt = this.now();

      const roundRecord = {
        round,
        targetId,
        hpBefore: bBefore.hP,
        hpAfter: bAfter.hP,
        hpDelta: bBefore.hP != null && bAfter.hP != null ? bBefore.hP - bAfter.hP : null,
        aBBefore: beforeCounters.aB ?? null,
        aBAfter: afterCounters.aB ?? null,
        dBefore: beforeCounters.d ?? null,
        dAfter: afterCounters.d ?? null,
        requestAt,
        acceptedAt: this.record.lastAttackAcceptedAt,
        settledAt,
      };
      this.save({
        pendingAttack: null,
        lastAttackSettledAt: settledAt,
        attackHistory: [...(this.record.attackHistory || []), roundRecord],
      });
      void this.records.archiveRound?.({
        id: `${session.battlefieldId}:${session.roleCodeId}:${round}:${requestAt}`,
        battlefieldId: session.battlefieldId,
        roleCodeId: session.roleCodeId,
        legionId: this.record.legionId,
        ...roundRecord,
      });

      this.coordinator.recordAttackProgress(session.battlefieldId, this.record.legionId, targetId, bAfter.hP);
      this.diagnostic?.record('occupation.attack.settlement', {
        battlefieldId: session.battlefieldId,
        roleCodeId: session.roleCodeId,
        legionID: this.record.legionId,
        ...roundRecord,
      });
      if (bBefore.hP !== bAfter.hP) {
        this.diagnostic?.record('occupation.hp.changed', {
          battlefieldId: session.battlefieldId,
          legionID: this.record.legionId,
          buildingId: targetId,
          buildingType: bAfter.type,
          hpBefore: bBefore.hP,
          hpAfter: bAfter.hP,
          belongsLegionId: bAfter.belongsLegionId,
        });
      }

      // 攻击后立即检测是否死亡
      const postDeath = await this.checkRoleDeath(session, afterRole, beforeCounters);
      if (postDeath.dead) return { status: 'dead' };

      // 判定 HP 是否归零或归属是否已变化
      if (bAfter.belongsLegionId === this.record.legionId || bAfter.hP === 0) {
        const res = await this.confirmOccupation(session, targetId, bBefore.belongsLegionId);
        return { status: res.confirmed ? 'occupied' : 'occupation_pending' };
      }

      roundsOnThisTarget++;
      this.save({ state: 'ready' });
    }

    return { status: 'round_limit_reached' };
  }

  /**
   * 单账号完整运行入口：支持占领成功后继续自动选择下一个目标（受 maxTargets 控制）。
   */
  async run() {
    let completedTargets = 0;
    while (completedTargets < this.maxTargets) {
      let session;
      try {
        this.check();
        session = await this.open();
        if (this.record.state === 'dead') return;
        if (this.record.state === 'attack_unknown' && !this.record.pendingAttack) return;

        const prep = await this.prepareAndMarch(session);
        if (prep.done) return;

        // 行军等待期关闭连接释放并发槽位，到达检查时间点前再回连
        const waitMs = this.record.marchWaitMs ?? (this.record.accelerationSucceeded ? ACCELERATED_MARCH_CHECK_MS : MIN_MARCH_MS);
        const remainingWait = (this.record.marchStartedAt || 0) + waitMs - this.now();
        if (remainingWait > 2000 && !this.record.pendingAttack) {
          session.close();
          session = null;
          await this.sleep(remainingWait, this.signal);
          session = await this.open();
        }

        const result = await this.occupyTarget(session);
        if (result.status === 'occupied') {
          completedTargets++;
          continue;
        }
        return;
      } catch (error) {
        if (this.signal.aborted || error.stopped) {
          if (this.record && this.record.state !== 'dead') {
            this.save({
              state: this.record.pendingAttack ? 'attack_unknown' : 'stopped',
              error: '盐场测试已停止；已保留完整恢复记录',
            });
          }
          return;
        }
        const attempts = this.record?.attempts ?? ++this.entryFailures;
        if (this.record) this.save({ error: error.message });
        if (error.uncertain || attempts >= MAX_ATTEMPTS) {
          if (this.record) {
            const nextState = this.record.pendingAttack || (this.record.marchIntentAt && !this.record.marchAccepted)
              ? 'attack_unknown'
              : 'failed';
            this.save({ state: nextState });
            if (this.record.legionId != null) {
              this.coordinator.markRoleFailed(this.record.battlefieldId, this.record.legionId, this.record.roleCodeId);
            }
          } else {
            this.onUpdate({ tokenId: this.tokenId, state: 'failed', attempts, error: error.message });
          }
          return;
        }
        if (this.record) this.save({ attempts: attempts + 1 });
      } finally {
        session?.close();
      }
      try {
        await this.sleep(1500, this.signal);
      } catch (error) {
        if (!this.signal.aborted) throw error;
        if (this.record && this.record.state !== 'dead') {
          this.save({ state: this.record.pendingAttack ? 'attack_unknown' : 'stopped' });
        }
        return;
      }
    }
  }
}

/**
 * 批量调度入口：
 * - 第一阶段串行准备、布阵、识别军团分组、选址、行军与加速（遵守单连接峰值/槽位控制）；
 * - 第二阶段按军团独立并发推进（不同军团之间互不阻塞，单个军团失败或某角色死亡不影响其他军团）。
 */
export async function runSaltTestBatch(runners, signal, options = {}) {
  const coordinator = options.coordinator || new SaltTestCoordinator({
    occupancyOptions: options.occupancyOptions || {},
    diagnostic: options.diagnostic || null,
  });
  for (const runner of runners) runner.coordinator = coordinator;

  // 第一阶段：逐号进场准备、自动识别军团并出发（含单次加速判断）
  for (const runner of runners) {
    if (signal.aborted) break;
    let session;
    try {
      session = await runner.open();
      if (runner.record.state === 'dead') continue;
      await runner.prepareAndMarch(session);
    } catch (error) {
      if (signal.aborted || error.stopped) {
        if (runner.record && runner.record.state !== 'dead') {
          runner.save({ state: runner.record.pendingAttack ? 'attack_unknown' : 'stopped', error: '盐场测试已停止' });
        }
        break;
      }
      if (runner.record) {
        runner.save({
          state: error.uncertain ? 'attack_unknown' : 'failed',
          error: error.message,
        });
        if (runner.record.legionId != null) {
          coordinator.markRoleFailed(runner.record.battlefieldId, runner.record.legionId, runner.record.roleCodeId);
        }
      } else {
        runner.onUpdate({ tokenId: runner.tokenId, state: 'failed', attempts: 1, error: error.message });
      }
    } finally {
      session?.close();
    }
  }

  if (signal.aborted) return coordinator;

  // 第二阶段：按 battlefieldId + legionId 分组，不同军团独立并行，同军团内各账号协作轮攻
  const runnersByLegion = new Map();
  for (const runner of runners) {
    const rec = runner.record;
    if (!rec || ['dead', 'failed', 'blocked', 'stopped'].includes(rec.state)) continue;
    const key = `${rec.battlefieldId}:${rec.legionId}`;
    if (!runnersByLegion.has(key)) runnersByLegion.set(key, []);
    runnersByLegion.get(key).push(runner);
  }

  await Promise.allSettled(
    [...runnersByLegion.values()].map(async groupRunners => {
      await Promise.allSettled(groupRunners.map(runner => runner.run()));
    }),
  );

  return coordinator;
}
