import { abortError, wait } from '../saltField/runner.js';
import {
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
  saltTestTargetLegal,
} from './model.js';
import { computeMarchCheckDeadlineMs, tryAccelerateMarch } from './accelerator.js';
import { SaltTestCoordinator } from './coordinator.js';

// SALT_TEST_V4_20261127
export { abortError, wait };

const MAX_CONSECUTIVE_ZERO_HP_ROUNDS = 2;
const MAX_BLOCKED_RESELECTS = 3;
const SETTLEMENT_POLL_ATTEMPTS = 3;
const SETTLEMENT_POLL_INTERVAL_MS = 800;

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
    releaseConnectionDuringCooldown = true,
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
      releaseConnectionDuringCooldown,
      occupancyOptions,
    });
    this.record = null;
    this.entryFailures = 0;
    this.lastObservedState = null;
    this.staggerApplied = false;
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
        this.coordinator.restoreRoleRecord({
          battlefieldId: session.battlefieldId,
          legionId: this.record.legionId,
          roleCodeId: session.roleCodeId,
          record: this.record,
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
        // 刷新恢复后若本次行军尚未达到加速上限，允许受控补加速（受防重与10s阈值约束）
        if (!this.record.accelerationAttempted) {
          await tryAccelerateMarch({
            session,
            record: this.record,
            save: patch => this.save(patch),
            now: this.now,
            sleep: this.sleep,
            signal: this.signal,
            diagnostic: this.diagnostic,
            enableAcceleration: this.enableAcceleration,
          });
        }
        return { done: false, readyForOccupy: true };
      }
      throw Object.assign(new Error('此前行军提交结果不明；没有可证明未执行的证据，停止重发'), { uncertain: true });
    }

    role = await this.ensureTeamReady(session, role);
    if (!role || this.record.state === 'dead') return { done: true, reason: 'dead' };
    if (role.state !== 'idle') throw new Error('角色尚未空闲，未提交行军');

    let marchResp = null;
    let marchRetries = 0;
    let lastRejectionError = null;
    while (true) {
      this.save({ state: 'targeting', target: null, error: null });
      const selection = this.coordinator.selectTarget({
        battlefieldId: session.battlefieldId,
        legionId: this.record.legionId,
        role,
        snapshot: session.snapshot,
        excluded: this.record.excluded,
      });

      if (!selection.target) {
        if (lastRejectionError) throw lastRejectionError;
        const hasBlocked = selection.blockedCandidates.length > 0 || selection.crossLegionConflicts.length > 0;
        const reason = hasBlocked
          ? `全部候选据点均被其他俱乐部驻守、缺HP、无法核验或跨军团冲突（已拦截 ${selection.blockedCandidates.length + selection.crossLegionConflicts.length} 个）`
          : '未找到动态地图确认且合法的可达目标据点';
        this.save({ state: hasBlocked ? 'blocked' : 'failed', error: reason });
        return { done: true, reason: hasBlocked ? 'blocked' : 'no-target' };
      }

      const target = selection.target;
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
          acceleratedAt: null,
        });
        return { done: false, readyForOccupy: true };
      }

      this.save({
        target,
        state: 'submitting',
        marchIntentAt: this.now(),
        marchAccepted: false,
        marchId: null,
        accelerationIntentAt: null,
        accelerationAttempted: false,
        accelerationAttempts: 0,
        accelerationConfirmedCount: 0,
        accelerationSucceeded: false,
        accelerationEffectConfirmed: false,
        acceleratedAt: null,
        marchRemainingBeforeMs: null,
        marchRemainingAfterMs: null,
        marchWaitMs: MIN_MARCH_MS * Math.max(1, Number(target?.buildingHops) || 1),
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
        break;
      } catch (error) {
        if (error.serverRejected) {
          lastRejectionError = error;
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
          marchRetries++;
          if (marchRetries < MAX_ATTEMPTS) {
            continue;
          }
        }
        throw error;
      }
    }

    await this.fresh(session).catch(() => null);
    await tryAccelerateMarch({
      session,
      record: this.record,
      save: patch => this.save(patch),
      now: this.now,
      sleep: this.sleep,
      signal: this.signal,
      diagnostic: this.diagnostic,
      startMarchResponse: marchResp,
      enableAcceleration: this.enableAcceleration,
    });

    if (this.record.state !== 'waiting_arrival') {
      this.save({ state: 'waiting_arrival' });
    }
    return { done: false, readyForOccupy: true };
  }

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
    const dChanged = pending.dBefore != null && afterCounters.d != null && afterCounters.d > pending.dBefore;
    const hpChanged = pending.hpBefore != null && bState.hP != null && bState.hP < pending.hpBefore;
    const captured = bState.belongsLegionId === this.record.legionId;

    // 仅当本角色个人计数（aB/d）明确变化或目标已确认归属本军团时才判定已结算；
    // 仅目标 HP 下降而本号计数未变可能是其他玩家攻击所致，继续保持未决以防误判。
    if (aBChanged || dChanged || captured) {
      const entry = {
        round: pending.round,
        targetId: pending.targetId,
        hpBefore: pending.hpBefore,
        hpAfter: bState.hP,
        hpDelta: pending.hpBefore != null && bState.hP != null ? pending.hpBefore - bState.hP : null,
        aBBefore: pending.aBBefore,
        aBAfter: afterCounters.aB,
        dBefore: pending.dBefore,
        dAfter: afterCounters.d,
        requestAt: pending.requestAt,
        settledAt: this.now(),
        reconciled: true,
      };
      this.coordinator.clearTargetVerificationPending(
        session.battlefieldId,
        this.record.legionId,
        pending.targetId,
        session.roleCodeId,
      );
      this.save({
        pendingAttack: null,
        frozenTarget: null,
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

    const freezeAt = this.now();
    this.coordinator.markTargetVerificationPending(
      session.battlefieldId,
      this.record.legionId,
      pending.targetId,
      { roleCodeId: session.roleCodeId, reason: 'reconcile-still-unknown', mode: 'freeze-all' },
    );
    this.save({
      state: 'attack_unknown',
      frozenTarget: { buildingId: pending.targetId, reason: 'reconcile-still-unknown', mode: 'freeze-all', at: freezeAt },
      error: hpChanged
        ? '目标 HP 下降但本角色个人计数未变化，无法确认由本号造成，继续保持待核验（禁止重发）'
        : '上次攻击结果仍不明，已停止继续攻击（禁止盲目重发）',
    });
    return { resolved: false };
  }

  /**
   * 攻击接受后短轮询等待结算落地，避免单次 fresh() 过早读到未更新的 HP/aB。
   */
  async waitForAttackSettlement(session, targetId, hpBefore, beforeCounters) {
    let afterRole = null;
    let bAfter = null;
    for (let poll = 0; poll < SETTLEMENT_POLL_ATTEMPTS; poll++) {
      afterRole = await this.fresh(session);
      const afterCounters = counters(afterRole);
      bAfter = readBuildingState(session.snapshot, targetId);
      const hpDropped = hpBefore != null && bAfter.hP != null && bAfter.hP < hpBefore;
      const aBIncreased = beforeCounters.aB != null && afterCounters.aB != null && afterCounters.aB > beforeCounters.aB;
      const dIncreased = beforeCounters.d != null && afterCounters.d != null && afterCounters.d > beforeCounters.d;
      const captured = bAfter.belongsLegionId === this.record.legionId;
      if (hpDropped || aBIncreased || dIncreased || captured || bAfter.hP === 0) {
        return { afterRole, afterCounters, bAfter, polls: poll + 1, observedChange: true };
      }
      if (poll + 1 < SETTLEMENT_POLL_ATTEMPTS) {
        await this.sleep(SETTLEMENT_POLL_INTERVAL_MS, this.signal);
      }
    }
    return { afterRole, afterCounters: counters(afterRole), bAfter, polls: SETTLEMENT_POLL_ATTEMPTS, observedChange: false };
  }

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
          frozenTarget: null,
          target: null,
          marchIntentAt: null,
          marchStartedAt: null,
          marchAccepted: false,
          marchId: null,
          accelerationIntentAt: null,
          accelerationAttempted: false,
          accelerationAttempts: 0,
          accelerationConfirmedCount: 0,
          accelerationSucceeded: false,
          accelerationEffectConfirmed: false,
          acceleratedAt: null,
          marchRemainingBeforeMs: null,
          marchRemainingAfterMs: null,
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
        return { confirmed: false, reason: 'captured-by-other-legion', reselectable: true };
      }
      await this.sleep(1500, this.signal);
    } while (this.now() < end);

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
    return { confirmed: false, reason: 'owner-update-timeout', reselectable: false };
  }

  /**
   * 冷却或错峰等待期间释放连接槽位，避免在 maxActive 较小时饿死同军团或其他军团账号。
   */
  async sleepReleasingSession(sessionRef, waitMs) {
    if (waitMs <= 0) return;
    if (this.releaseConnectionDuringCooldown && waitMs >= 2000 && sessionRef.current) {
      sessionRef.current.close();
      sessionRef.current = null;
      await this.sleep(waitMs, this.signal);
      sessionRef.current = await this.open();
      return;
    }
    await this.sleep(waitMs, this.signal);
  }

  /**
   * 到达核验 + 连续攻击与自动占领循环。
   */
  async occupyTarget(sessionRef) {
    if (this.record.state === 'dead') return { status: 'dead' };

    if (this.record.pendingAttack) {
      const rec = await this.reconcilePendingAttack(sessionRef.current);
      if (rec.dead) return { status: 'dead' };
      if (!rec.resolved) return { status: 'attack_unknown' };
      if (rec.hpAfter === 0) {
        const res = await this.confirmOccupation(sessionRef.current, this.record.target?.buildingId, -1);
        return { status: res.confirmed ? 'occupied' : 'occupation_pending', reselectable: res.reselectable };
      }
    }

    if (!this.record.target || !this.record.marchAccepted) {
      throw new Error('缺少已确认的行军目标，无法开始攻击');
    }

    const targetId = this.record.target.buildingId;
    const deadlineMs = computeMarchCheckDeadlineMs(this.record);
    const remainingWait = deadlineMs - this.now();
    if (remainingWait > 0) {
      await this.sleepReleasingSession(sessionRef, remainingWait);
    }

    const arrival = await this.waitUntil(
      sessionRef.current,
      r => arrived(r, this.record.target),
      this.arrivalPollTimeoutMs,
      'march.arrival.check',
    );
    if (arrival.dead) return { status: 'dead' };

    // 若抵达前同军团队友已占领该目标，直接清理本目标并允许切往下一目标
    const preStop = this.coordinator.isTargetStoppedForGroup(sessionRef.current.battlefieldId, this.record.legionId, targetId);
    if (preStop === 'occupied') {
      this.save({ state: 'occupied', target: null, marchIntentAt: null, marchStartedAt: null, marchAccepted: false });
      return { status: 'occupied' };
    }

    this.save({ state: 'ready', error: null });

    // 同军团多号首次进入攻击前做轻量错峰，避免所有队友在同一毫秒齐射
    if (!this.staggerApplied) {
      this.staggerApplied = true;
      const staggerMs = this.coordinator.getRoleStaggerMs(
        sessionRef.current.battlefieldId,
        this.record.legionId,
        sessionRef.current.roleCodeId,
        this.attackIntervalMs,
      );
      if (staggerMs > 0) {
        await this.sleepReleasingSession(sessionRef, staggerMs);
      }
    }

    let roundsOnThisTarget = 0;
    let consecutiveZeroHpRounds = 0;

    while (roundsOnThisTarget < this.maxRoundsPerTarget) {
      this.check();
      const session = sessionRef.current;

      const groupStop = this.coordinator.isTargetStoppedForGroup(session.battlefieldId, this.record.legionId, targetId);
      if (groupStop === 'occupied') {
        this.save({ state: 'occupied', target: null, marchIntentAt: null, marchStartedAt: null, marchAccepted: false });
        return { status: 'occupied' };
      }
      if (groupStop === 'pending') {
        this.save({ state: 'occupation_pending' });
        return { status: 'occupation_pending' };
      }
      if (groupStop === 'verification_pending') {
        this.save({
          state: 'attack_unknown',
          error: `同军团目标 ${targetId} 存在待核验攻击，已冻结后续攻击直到状态核验`,
        });
        return { status: 'attack_unknown' };
      }

      // 优先检查跨刷新冷却；若需等待 >= 2s，先释放连接槽位再等，不空占 maxActive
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
        await this.sleepReleasingSession(sessionRef, cooldownMs);
        continue;
      }

      const activeSession = sessionRef.current;
      const role = await this.fresh(activeSession);
      const deathCheck = await this.checkRoleDeath(activeSession, role, this.record.deathBaseline || null);
      if (deathCheck.dead) return { status: 'dead' };
      const currentRole = deathCheck.role;

      if (!arrived(currentRole, this.record.target)) {
        throw new Error(`角色状态(${currentRole?.state})或坐标已不在目标 ${targetId}，停止攻击`);
      }

      const bBefore = readBuildingState(activeSession.snapshot, targetId);
      if (bBefore.belongsLegionId === this.record.legionId) {
        const res = await this.confirmOccupation(activeSession, targetId, this.record.target.belongsLegionId);
        return { status: res.confirmed ? 'occupied' : 'occupation_pending', reselectable: res.reselectable };
      }
      const tileForCheck = bBefore.exists
        ? { id: targetId, type: bBefore.type, belongsLegionId: bBefore.belongsLegionId, liveConfirmed: true }
        : null;
      if (!saltTestTargetLegal(tileForCheck, this.record.legionId)) {
        this.coordinator.releaseTarget(activeSession.battlefieldId, this.record.legionId, targetId);
        this.save({ state: 'blocked', error: `目标 ${targetId} 已不满足合法攻击条件` });
        return { status: 'blocked', reselectable: true, reason: 'target-no-longer-legal' };
      }
      if (bBefore.hP == null) {
        this.save({ state: 'blocked', error: `目标 ${targetId} 缺少服务器 HP 字段，失败关闭停止攻击` });
        return { status: 'blocked', reselectable: false, reason: 'building-hp-missing' };
      }
      if (bBefore.hP === 0) {
        const res = await this.confirmOccupation(activeSession, targetId, bBefore.belongsLegionId);
        return { status: res.confirmed ? 'occupied' : 'occupation_pending', reselectable: res.reselectable };
      }

      const occupancy = inspectBuildingOccupancy(targetId, this.record.legionId, activeSession.snapshot, this.occupancyOptions);
      if (occupancy.blocked) {
        const targetLevelBlock = [
          'other-legion-occupant-detected',
          'other-legion-in-building-field',
          'building-occupant-legion-unverifiable',
        ].includes(occupancy.reason);
        if (targetLevelBlock) {
          this.coordinator.blockTarget(activeSession.battlefieldId, this.record.legionId, targetId);
        }
        this.save({
          state: 'blocked',
          blockedTargets: [...new Set([...(this.record.blockedTargets || []), targetId])],
          error: `中立据点 ${targetId} 禁止攻击（${occupancy.reason}）`,
        });
        this.diagnostic?.record('occupation.target.blocked', {
          battlefieldId: activeSession.battlefieldId,
          roleCodeId: activeSession.roleCodeId,
          legionID: this.record.legionId,
          buildingId: targetId,
          buildingType: bBefore.type,
          hP: bBefore.hP,
          belongsLegionId: bBefore.belongsLegionId,
          reason: occupancy.reason,
          otherLegions: occupancy.otherLegions,
          evidence: occupancy.evidence,
        });
        return { status: 'blocked', reselectable: targetLevelBlock, reason: occupancy.reason };
      }

      // 申请同军团目标级发攻许可（防止残血并发溢出与同毫秒齐射）
      const permit = this.coordinator.tryAcquireAttackPermit(
        activeSession.battlefieldId,
        this.record.legionId,
        targetId,
        activeSession.roleCodeId,
        bBefore.hP,
      );
      if (!permit.granted) {
        if (permit.reason === 'target-verification-pending') {
          this.save({
            state: 'attack_unknown',
            error: `同军团目标 ${targetId} 存在待核验攻击，已冻结后续攻击`,
          });
          return { status: 'attack_unknown' };
        }
        if (permit.reason === 'teammate-settlement-unconfirmed') {
          await this.sleep(1000, this.signal);
          continue;
        }
        if (['already-occupied', 'capture-pending', 'hp-zero'].includes(permit.reason)) {
          continue;
        }
        await this.sleep(500, this.signal);
        continue;
      }

      try {
        const beforeCounters = counters(currentRole);
        const round = (this.record.attackRound || 0) + 1;
        const requestAt = this.now();
        const prevAttackAt = Math.max(this.record.lastAttackRequestAt || 0, this.record.lastAttackAcceptedAt || 0);
        const intervalSincePrevMs = prevAttackAt > 0 ? requestAt - prevAttackAt : null;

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
          battlefieldId: activeSession.battlefieldId,
          roleCodeId: activeSession.roleCodeId,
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
          acceptedResp = await activeSession.send('war_startattackbuilding', { buildingId: targetId });
          const acceptedAt = this.now();
          this.save({
            lastAttackAcceptedAt: acceptedAt,
            nextAllowedAttackAt: Math.max(this.record.nextAllowedAttackAt || 0, acceptedAt + this.attackIntervalMs),
          });
          this.diagnostic?.record('occupation.attack.accepted', {
            battlefieldId: activeSession.battlefieldId,
            roleCodeId: activeSession.roleCodeId,
            legionID: this.record.legionId,
            buildingId: targetId,
            round,
            requestSeq: activeSession.lastSeq ?? null,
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
              battlefieldId: activeSession.battlefieldId,
              roleCodeId: activeSession.roleCodeId,
              legionID: this.record.legionId,
              buildingId: targetId,
              round,
              code: error.code ?? null,
              message: error.message,
              serverResponse: error.serverResponse ?? null,
            });
            return { status: 'rejected', error };
          }
          const unknownAt = this.now();
          this.coordinator.markTargetVerificationPending(
            activeSession.battlefieldId,
            this.record.legionId,
            targetId,
            { roleCodeId: activeSession.roleCodeId, reason: 'attack_unknown', mode: 'freeze-all' },
          );
          this.save({
            state: 'attack_unknown',
            frozenTarget: { buildingId: targetId, reason: 'attack_unknown', mode: 'freeze-all', at: unknownAt },
            error: `第 ${round} 轮攻击响应不明，已冻结本军团对该目标的后续攻击：${error.message}`,
          });
          this.diagnostic?.record('occupation.attack.unknown', {
            battlefieldId: activeSession.battlefieldId,
            roleCodeId: activeSession.roleCodeId,
            legionID: this.record.legionId,
            buildingId: targetId,
            round,
            message: error.message,
            requiresVerification: true,
            legionTargetFrozen: true,
          });
          return { status: 'attack_unknown', error };
        }

        // 短轮询核验攻击结算（HP 下降 / aB 增长 / 归属变化 / 死亡）
        const settled = await this.waitForAttackSettlement(activeSession, targetId, bBefore.hP, beforeCounters);
        const { afterRole, afterCounters, bAfter, polls, observedChange } = settled;
        const settledAt = this.now();
        if (!observedChange) {
          // 轮询窗口内未观察到任何 HP/个人计数/归属变化：疑似延迟结算，保留 pendingAttack 并全军团持久化冻结
          this.coordinator.markTargetVerificationPending(
            activeSession.battlefieldId,
            this.record.legionId,
            targetId,
            { roleCodeId: activeSession.roleCodeId, reason: 'settlement-unconfirmed', mode: 'freeze-all' },
          );
          this.save({
            state: 'attack_unknown',
            frozenTarget: { buildingId: targetId, reason: 'settlement-unconfirmed', mode: 'freeze-all', at: settledAt },
            error: `第 ${round} 轮攻击已接受但轮询 ${polls} 次未观察到任何结算变化，保留未决并冻结本军团目标待核验`,
          });
          this.diagnostic?.record('occupation.attack.unknown', {
            battlefieldId: activeSession.battlefieldId,
            roleCodeId: activeSession.roleCodeId,
            legionID: this.record.legionId,
            buildingId: targetId,
            round,
            reason: 'settlement-unconfirmed',
            polls,
            requiresVerification: true,
            legionTargetFrozen: true,
          });
          return { status: 'attack_unknown' };
        }
        this.coordinator.clearTargetVerificationPending(
          activeSession.battlefieldId,
          this.record.legionId,
          targetId,
          activeSession.roleCodeId,
        );
        const hpDelta = bBefore.hP != null && bAfter.hP != null ? bBefore.hP - bAfter.hP : null;

        const roundRecord = {
          round,
          targetId,
          hpBefore: bBefore.hP,
          hpAfter: bAfter.hP,
          hpDelta,
          hpDeltaMatchesSingleHit: hpDelta === 1,
          settlementPolls: polls,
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
          id: `${activeSession.battlefieldId}:${activeSession.roleCodeId}:${round}:${requestAt}`,
          battlefieldId: activeSession.battlefieldId,
          roleCodeId: activeSession.roleCodeId,
          legionId: this.record.legionId,
          ...roundRecord,
        });

        this.coordinator.recordAttackProgress(activeSession.battlefieldId, this.record.legionId, targetId, bAfter.hP);
        this.diagnostic?.record('occupation.attack.settlement', {
          battlefieldId: activeSession.battlefieldId,
          roleCodeId: activeSession.roleCodeId,
          legionID: this.record.legionId,
          ...roundRecord,
        });
        if (bBefore.hP !== bAfter.hP) {
          this.diagnostic?.record('occupation.hp.changed', {
            battlefieldId: activeSession.battlefieldId,
            legionID: this.record.legionId,
            buildingId: targetId,
            buildingType: bAfter.type,
            hpBefore: bBefore.hP,
            hpAfter: bAfter.hP,
            hpDelta,
            belongsLegionId: bAfter.belongsLegionId,
          });
        }

        const postDeath = await this.checkRoleDeath(activeSession, afterRole, beforeCounters);
        if (postDeath.dead) return { status: 'dead' };

        if (bAfter.belongsLegionId === this.record.legionId || bAfter.hP === 0) {
          const res = await this.confirmOccupation(activeSession, targetId, bBefore.belongsLegionId);
          return { status: res.confirmed ? 'occupied' : 'occupation_pending', reselectable: res.reselectable };
        }

        // 连续无扣血保护：避免据点免疫/保护期/无效攻击导致空转 120 轮
        if (hpDelta == null || hpDelta <= 0) {
          consecutiveZeroHpRounds++;
          if (consecutiveZeroHpRounds >= MAX_CONSECUTIVE_ZERO_HP_ROUNDS) {
            this.coordinator.markTargetVerificationPending(
              activeSession.battlefieldId,
              this.record.legionId,
              targetId,
              { roleCodeId: activeSession.roleCodeId, reason: 'consecutive-zero-hp-delta', mode: 'freeze-all' },
            );
            this.save({
              state: 'blocked',
              frozenTarget: { buildingId: targetId, reason: 'consecutive-zero-hp-delta', mode: 'freeze-all', at: this.now() },
              blockedTargets: [...new Set([...(this.record.blockedTargets || []), targetId])],
              error: `连续 ${consecutiveZeroHpRounds} 轮攻击后目标 ${targetId} HP 未下降（${bBefore.hP}→${bAfter.hP}），已停止空打待核验`,
            });
            this.diagnostic?.record('occupation.target.blocked', {
              battlefieldId: activeSession.battlefieldId,
              roleCodeId: activeSession.roleCodeId,
              legionID: this.record.legionId,
              buildingId: targetId,
              reason: 'consecutive-zero-hp-delta',
              consecutiveZeroHpRounds,
              hpBefore: bBefore.hP,
              hpAfter: bAfter.hP,
              protectTime: bAfter.protectTime,
            });
            return { status: 'blocked', reselectable: false, reason: 'consecutive-zero-hp-delta' };
          }
        } else {
          consecutiveZeroHpRounds = 0;
        }

        roundsOnThisTarget++;
        this.save({ state: 'ready' });
      } finally {
        this.coordinator.releaseAttackPermit(
          activeSession.battlefieldId,
          this.record.legionId,
          targetId,
          activeSession.roleCodeId,
        );
      }
    }

    return { status: 'round_limit_reached' };
  }

  /**
   * 单账号完整运行入口：支持占领成功后自动选择下一目标，以及目标级受阻后受限重选。
   */
  async run() {
    let completedTargets = 0;
    let blockedReselects = 0;
    while (completedTargets < this.maxTargets) {
      const sessionRef = { current: null };
      try {
        this.check();
        sessionRef.current = await this.open();
        if (this.record.state === 'dead') return;
        if (this.record.state === 'attack_unknown' && !this.record.pendingAttack) return;

        const prep = await this.prepareAndMarch(sessionRef.current);
        if (prep.done) return;

        const deadlineMs = computeMarchCheckDeadlineMs(this.record);
        const remainingWait = deadlineMs - this.now();
        if (remainingWait > 2000 && !this.record.pendingAttack) {
          await this.sleepReleasingSession(sessionRef, remainingWait);
        }

        const result = await this.occupyTarget(sessionRef);
        if (result.status === 'occupied') {
          completedTargets++;
          this.staggerApplied = false;
          continue;
        }
        if (result.status === 'blocked' && result.reselectable && blockedReselects < MAX_BLOCKED_RESELECTS) {
          blockedReselects++;
          this.staggerApplied = false;
          this.save({
            target: null,
            marchIntentAt: null,
            marchStartedAt: null,
            marchAccepted: false,
            marchId: null,
            accelerationIntentAt: null,
            accelerationAttempted: false,
            accelerationAttempts: 0,
            accelerationConfirmedCount: 0,
            accelerationSucceeded: false,
            accelerationEffectConfirmed: false,
            acceleratedAt: null,
            marchRemainingBeforeMs: null,
            marchRemainingAfterMs: null,
            excluded: [...new Set([...(this.record.excluded || []), ...(this.record.blockedTargets || [])])],
            state: 'targeting',
            error: null,
          });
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
        sessionRef.current?.close();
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

export async function runSaltTestBatch(runners, signal, options = {}) {
  const coordinator = options.coordinator || new SaltTestCoordinator({
    occupancyOptions: options.occupancyOptions || {},
    diagnostic: options.diagnostic || null,
  });
  for (const runner of runners) runner.coordinator = coordinator;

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
