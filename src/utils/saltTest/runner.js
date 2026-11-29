import { abortError, wait } from '../saltField/runner.js';
import {
  ATTACK_INTERVAL_MS,
  MAX_ATTEMPTS,
  MIN_MARCH_MS,
  MIN_RULE_ATTACK_INTERVAL_MS,
  NAVIGATION_VERSION,
  TEAM,
  arrived,
  assertBattlefieldActive,
  attackEvidence,
  settledAttack,
  computeAttackCooldownMs,
  counters,
  detectRoleDeath,
  readBuildingState,
  normalizePosition,
  samePosition,
  saltTestTargetLegal,
} from './model.js';
import { computeMarchCheckDeadlineMs, inspectOwnMarch, tryAccelerateMarch } from './accelerator.js';
import { SaltTestCoordinator } from './coordinator.js';

// SALT_TEST_V7_20261129
export { abortError, wait };

const MAX_BLOCKED_RESELECTS = 3;
const SETTLEMENT_TIMEOUT_MS = 15000;
const SETTLEMENT_POLL_INTERVAL_MS = 1000;
const TEAMMATE_POLL_MS = 2000;
const TEAMMATE_NO_PROGRESS_MS = 30000;
const temporaryOccupancy = new Set(['building-occupant-legion-unverifiable', 'role-legion-unverifiable',
  'occupancy-unverifiable-single-role-snapshot']);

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
    this.capturesThisRun = new Set();
    this.handledThisRun = new Set();
    this.entryFailures = 0;
    this.lastObservedState = null;
    this.staggerApplied = false;
  }

  check() {
    if (this.signal.aborted) throw abortError();
  }

  save(changes) {
    const next = { ...this.record, ...changes, updatedAt: this.now() };
    this.records.save(next);
    Object.assign(this.record, next);
    this.onUpdate({ ...this.record, batchOccupiedCount: this.capturesThisRun.size });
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
    let session;
    let entryAttempts = 0;
    while (!session) {
      this.check();
      entryAttempts++;
      try {
        session = await this.connect(this.tokenId, this.signal, this.record?.roleCodeId);
      } catch (error) {
        this.entryFailures++;
        this.diagnostic?.record('entry.failed', { attempt: entryAttempts, totalFailures: this.entryFailures, message: error.message });
        if (error.uncertain || error.stopped || error.battlefieldEnded || this.signal.aborted) throw error;
        if (entryAttempts >= MAX_ATTEMPTS) throw Object.assign(error, { entryExhausted: true });
        await this.sleep(1500, this.signal);
      }
    }
    try {
      this.check();
      if (
        this.record
        && (String(this.record.battlefieldId) !== String(session.battlefieldId)
          || this.record.roleCodeId !== session.roleCodeId)
      ) {
        throw Object.assign(new Error('战场或角色身份已变化，停止盐场测试'), { uncertain: true });
      }
      const firstOpen = !this.record;
      this.coordinator.restoreBattlefield(session.battlefieldId, this.records);
      const registered = this.coordinator.getGroup(session.battlefieldId, session.role?.legionID).accounts.get(String(session.roleCodeId));
      if (registered && registered.tokenId !== this.tokenId) {
        throw Object.assign(new Error('本批已登记同一战场角色，跳过重复账号'), { uncertain: true });
      }
      const existing = this.records.get(session.battlefieldId, session.roleCodeId);
      this.record = existing || this.record || {
        tokenId: this.tokenId,
        battlefieldId: session.battlefieldId,
        roleCodeId: session.roleCodeId,
        legionId: session.role?.legionID ?? null,
        state: 'pending',
        attempts: 1,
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
      if (existing?.legionId != null && session.role?.legionID != null
        && Number(existing.legionId) !== Number(session.role.legionID)) {
        throw Object.assign(new Error('战场军团身份已变化，停止本号'), { uncertain: true });
      }
      this.record.tokenId = this.tokenId;
      if (session.role?.legionID != null) this.record.legionId = Number(session.role.legionID);
      if (firstOpen) {
        const group = this.coordinator.getGroup(session.battlefieldId, this.record.legionId);
        for (const id of group.captureCredits.get(String(session.roleCodeId)) || []) {
          this.capturesThisRun.add(id);
          this.handledThisRun.add(id);
        }
        this.record.attempts = 1;
        this.record.excluded = [];
        this.record.finishReason = null;
        this.record.blockedTargets = this.record.frozenTarget?.reason === 'consecutive-zero-hp-delta'
          ? [this.record.frozenTarget.buildingId] : [];
        if (this.record.state === 'occupation_pending' && this.record.target && !this.record.capturePending) {
          this.record.capturePending = { buildingId: this.record.target.buildingId, previousOwner: this.record.target.belongsLegionId };
        }
      }
      this.save({ entryFailures: this.entryFailures });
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
    const role = session.takeInitialRole?.() || await session.refresh();
    assertBattlefieldActive(session.snapshot);
    if (this.record.legionId != null && role?.legionID != null && Number(role.legionID) !== Number(this.record.legionId)) {
      throw Object.assign(new Error('刷新后本人军团身份变化，停止本号'), { uncertain: true });
    }
    this.coordinator.reconcileAbsentRoles(session, this.record.legionId, this.records, this.now());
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
    const frozenId = this.record.pendingAttack?.targetId || this.record.frozenTarget?.buildingId;
    this.save({
      state: 'dead',
      deadAt,
      deathEvidence: detection,
      frozenTarget: null,
      pendingAttack: null,
      error: `角色已死亡（${detection.reason}），已立即停止该账号后续操作`,
    });
    if (frozenId) this.coordinator.clearTargetVerificationPending(session.battlefieldId, this.record.legionId, frozenId, session.roleCodeId);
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

  async waitForMarchIdle(session, role) {
    const start = this.now();
    let polls = 0;
    while (true) {
      this.check();
      const point = normalizePosition(role?.position);
      if (role?.state === 'idle' && point && point.x >= 0 && point.y >= 0) {
        if (polls) this.diagnostic?.record('march.idle.confirmed', { polls, waitedMs: this.now() - start, position: point });
        return role;
      }
      const detail = { state: role?.state, position: role?.position, polls, waitedMs: this.now() - start };
      if (this.now() - start >= SETTLEMENT_TIMEOUT_MS) {
        this.save({ state: 'idle_pending', error: '15 秒内未确认本人空闲及坐标，已暂停行军，可在下批重新核验' });
        this.diagnostic?.record('march.idle.timeout', detail);
        return null;
      }
      if (!polls) this.diagnostic?.record('march.idle.wait', detail);
      await this.sleep(SETTLEMENT_POLL_INTERVAL_MS, this.signal);
      const next = await this.checkRoleDeath(session, await this.fresh(session), this.record.deathBaseline);
      if (next.dead) return null;
      role = next.role;
      polls++;
    }
  }

  async prepareAndMarch(session) {
    if (this.record.state === 'dead') return { done: true, reason: 'dead' };
    let role = await this.fresh(session);
    const deathCheck = await this.checkRoleDeath(session, role, this.record.deathBaseline || null);
    if (deathCheck.dead) return { done: true, reason: 'dead' };
    role = deathCheck.role;
    if (!this.record.deathBaseline) this.save({ deathBaseline: counters(role) });

    if (!this.record.target && this.record.state === 'occupied' && this.handledThisRun.size >= this.maxTargets) {
      return { done: true, reason: 'occupied' };
    }
    if (this.record.pendingAttack || this.record.capturePending) return { done: false, readyForOccupy: true };
    if (this.record.frozenTarget?.reason === 'consecutive-zero-hp-delta') {
      const building = readBuildingState(session.snapshot, this.record.frozenTarget.buildingId);
      if (building.belongsLegionId === this.record.legionId) {
        this.save({ state: 'occupation_pending', capturePending: { buildingId: this.record.frozenTarget.buildingId,
          previousOwner: this.record.target?.belongsLegionId } });
        return { done: false, readyForOccupy: true };
      } else {
        this.save({ state: 'blocked', error: '连续无扣血的目标仍待核验' });
        return { done: true, reason: 'blocked' };
      }
    }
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
        if (!this.record.accelerationAttempted || this.record.pendingAcceleration) {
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
      if (this.record.marchAccepted && role?.state === 'combat' && samePosition(role.position, this.record.target)) {
        // An accepted march has already reached this tile. The arrival gate will wait for the actor's own idle state.
        return { done: false, readyForOccupy: true };
      }
      throw Object.assign(new Error('此前行军状态无法核实，已保留原意图并停止重发'), { uncertain: true });
    }

    role = await this.ensureTeamReady(session, role);
    if (!role || this.record.state === 'dead') return { done: true, reason: 'dead' };

    let marchResp = null;
    let marchRetries = 0;
    let lastRejectionError = null;
    while (true) {
      role = await this.waitForMarchIdle(session, role);
      if (!role) return { done: true, reason: this.record.state };
      if (session.role && (session.role.state !== role.state || !samePosition(session.role.position, role.position))) {
        const latest = await this.checkRoleDeath(session, await this.fresh(session), this.record.deathBaseline);
        if (latest.dead) return { done: true, reason: 'dead' };
        role = latest.role;
        continue;
      }
      this.save({ state: 'targeting', target: null, error: null });
      const selection = this.coordinator.selectTarget({
        battlefieldId: session.battlefieldId,
        legionId: this.record.legionId,
        role,
        snapshot: session.snapshot,
        roleCodeId: session.roleCodeId,
        excluded: this.record.excluded,
      });

      if (!selection.target) {
        if (lastRejectionError) throw lastRejectionError;
        const hasBlocked = selection.blockedCandidates.length > 0 || selection.crossLegionConflicts.length > 0;
        const reason = hasBlocked
          ? `全部候选据点均被其他俱乐部驻守、缺HP、无法核验或跨军团冲突（已拦截 ${selection.blockedCandidates.length + selection.crossLegionConflicts.length} 个）`
          : '未找到动态地图确认且合法的可达目标据点';
        const state = hasBlocked ? 'blocked' : this.handledThisRun.size ? 'occupied' : 'no_target';
        this.save({ state, error: state === 'occupied' ? null : reason,
          finishReason: hasBlocked ? reason : '当前已无可达的未占领候选' });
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
        pendingAcceleration: null,
        zeroHpRounds: 0,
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
        const acceptedMarch = inspectOwnMarch(session.snapshot, session.roleCodeId, marchResp, this.now(), { target });
        this.save({ state: 'marching', marchStartedAt: this.now(), marchAccepted: true, marchId: acceptedMarch.marchId });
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
          this.coordinator.releaseTarget(session.battlefieldId, this.record.legionId, target.buildingId, session.roleCodeId);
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
            const next = await this.checkRoleDeath(session, await this.fresh(session), this.record.deathBaseline);
            if (next.dead) return { done: true, reason: 'dead' };
            role = next.role;
            continue;
          }
        }
        throw error;
      }
    }

    await this.fresh(session);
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

  freezeAttack(session, reason, message) {
    const pending = this.record.pendingAttack;
    this.coordinator.markTargetVerificationPending(session.battlefieldId, this.record.legionId, pending.targetId,
      { roleCodeId: session.roleCodeId, reason, round: pending.round });
    this.save({ state: 'attack_unknown', frozenTarget: { buildingId: pending.targetId, reason,
      roleCodeId: session.roleCodeId, round: pending.round, at: this.now() }, error: message });
    this.diagnostic?.record('occupation.attack.unknown', { buildingId: pending.targetId,
      roleCodeId: session.roleCodeId, round: pending.round, reason, message, requiresVerification: true });
  }

  async waitForAttackSettlement(session, targetId, hpBefore, beforeCounters) {
    const pending = { aBBefore: beforeCounters.aB, dBefore: beforeCounters.d };
    const end = this.now() + SETTLEMENT_TIMEOUT_MS;
    let polls = 0;
    while (true) {
      const afterRole = await this.fresh(session);
      const bAfter = readBuildingState(session.snapshot, targetId);
      const proof = attackEvidence(pending, afterRole, bAfter, this.record.legionId);
      polls++;
      if (proof.resolved || this.now() >= end) {
        return { afterRole, afterCounters: counters(afterRole), bAfter, polls, proof, observedChange: proof.resolved };
      }
      await this.sleep(Math.min(SETTLEMENT_POLL_INTERVAL_MS, end - this.now()), this.signal);
    }
  }

  async reconcilePendingAttack(session, reconciled = true) {
    const pending = this.record.pendingAttack;
    if (!pending) return { resolved: true };
    let settled;
    try {
      settled = await this.waitForAttackSettlement(session, pending.targetId, pending.hpBefore,
        { aB: pending.aBBefore, d: pending.dBefore });
    } catch (error) {
      this.freezeAttack(session, 'settlement-read-failed', '攻击结算读取中断，保留本号意图与军团冻结：' + error.message);
      if (error.battlefieldEnded || this.signal.aborted) throw error;
      return { resolved: false };
    }
    const { afterRole, bAfter, proof, polls } = settled;
    if (!proof.resolved) {
      this.freezeAttack(session, 'settlement-unconfirmed', '本角色个人计数未变化或尚未到达终态，保留未决并停止续攻');
      return { resolved: false };
    }
    const settledAt = this.now();
    const { entry, changes } = settledAttack(this.record, afterRole, bAfter, proof, settledAt, polls, reconciled);
    const freeze = changes.frozenTarget;
    this.save(changes);
    this.coordinator.clearTargetVerificationPending(session.battlefieldId, this.record.legionId, pending.targetId, session.roleCodeId);
    if (freeze) {
      this.coordinator.markTargetVerificationPending(session.battlefieldId, this.record.legionId, pending.targetId,
        { roleCodeId: session.roleCodeId, reason: freeze.reason, round: pending.round });
    }
    if (proof.hit) this.coordinator.recordAttackProgress(session.battlefieldId, this.record.legionId, pending.targetId, bAfter.hP);
    void this.records.archiveRound?.({ id: `${session.battlefieldId}:${session.roleCodeId}:${pending.round}:${pending.requestAt}`,
      battlefieldId: session.battlefieldId, roleCodeId: session.roleCodeId, legionId: this.record.legionId, ...entry });
    this.diagnostic?.record('occupation.attack.settlement', { buildingId: pending.targetId, roleCodeId: session.roleCodeId, ...entry });
    if (entry.hpDelta) this.diagnostic?.record('occupation.hp.changed', { buildingId: pending.targetId, hpDelta: entry.hpDelta, hpAfter: bAfter.hP });
    if (proof.death) {
      this.confirmDeath(session, detectRoleDeath(afterRole, { d: pending.dBefore }, session.snapshot));
      return { resolved: true, dead: true };
    }
    return { resolved: true, blocked: Boolean(freeze), captured: proof.captured, hpAfter: bAfter.hP };
  }

  async confirmOccupation(session, buildingId, previousOwner) {
    this.coordinator.markCapturePending(session.battlefieldId, this.record.legionId, buildingId, previousOwner);
    this.save({ state: 'occupation_pending', capturePending: { buildingId, previousOwner }, error: null });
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
      const role = await this.fresh(session);
      const death = await this.checkRoleDeath(session, role, this.record.deathBaseline);
      if (death.dead) return { status: 'dead' };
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
        const alreadyKnown = this.coordinator.captureAlreadyKnown(session.battlefieldId, this.record.legionId, captureInfo);
        if (!alreadyKnown) this.capturesThisRun.add(buildingId);
        this.handledThisRun.add(buildingId);
        this.save({
          state: 'occupied',
          occupiedTargets: alreadyKnown ? this.record.occupiedTargets || [] : [...(this.record.occupiedTargets || []), captureInfo],
          capturePending: null,
          pendingAcceleration: null,
          finishReason: null,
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
        this.coordinator.markCaptureConfirmed(session.battlefieldId, this.record.legionId, buildingId, captureInfo);
        this.coordinator.clearTargetVerificationPending(session.battlefieldId, this.record.legionId, buildingId, session.roleCodeId);
        this.diagnostic?.record('occupation.capture.confirmed', captureInfo);
        return { status: 'occupied', confirmed: true, captureInfo };
      }
      if (lastBuilding.belongsLegionId > 0 && previousOwner != null && lastBuilding.belongsLegionId !== Number(previousOwner)) {
        this.coordinator.finishCapture(session.battlefieldId, this.record.legionId, buildingId);
        this.save({
          state: 'blocked',
          capturePending: null, excluded: [...new Set([...(this.record.excluded || []), buildingId])],
          error: `据点 ${buildingId} 已被其他军团(${lastBuilding.belongsLegionId})占领`,
        });
        this.diagnostic?.record('occupation.capture.failed', {
          battlefieldId: session.battlefieldId,
          legionID: this.record.legionId,
          buildingId,
          reason: 'captured-by-other-legion',
          actualOwner: lastBuilding.belongsLegionId,
        });
        return { status: 'blocked', confirmed: false, reason: 'captured-by-other-legion', reselectable: true };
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
    return { status: 'occupation_pending', confirmed: false, reason: 'owner-update-timeout', reselectable: false };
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

  async observeBusyTarget(field, legion, targetId, initialHp) {
    let hp = initialHp;
    let observedMs = 0;
    let delay = TEAMMATE_POLL_MS;
    while (observedMs < TEAMMATE_NO_PROGRESS_MS) {
      await this.sleep(delay, this.signal);
      this.check();
      if (this.coordinator.isTargetStoppedForGroup(field, legion, targetId)) return { retry: true };
      let session;
      try {
        session = await this.open();
        await this.fresh(session);
        const tile = readBuildingState(session.snapshot, targetId);
        if (!tile.exists || tile.hP == null || tile.hP === 0 || tile.belongsLegionId === legion) return { retry: true };
        const occupancy = this.coordinator.inspectOccupancy(field, legion, targetId, session.snapshot, this.occupancyOptions);
        const active = this.coordinator.getGroup(field, legion).inFlightAttacks.get(targetId)?.size || 0;
        const unknown = temporaryOccupancy.has(occupancy.reason);
        if (!occupancy.waitForTeammate && !unknown && (occupancy.blocked || !active)) return { retry: true };
        // Only successful samples add their scheduled interval. Slot, network and background-tab delays do not.
        const progressed = tile.hP < hp;
        observedMs = progressed ? 0 : observedMs + delay;
        hp = tile.hP;
        this.diagnostic?.record('occupation.teammate.sample', { buildingId: targetId, hp, observedMs, delay,
          reason: occupancy.reason, inFlight: active });
        if (observedMs >= TEAMMATE_NO_PROGRESS_MS) return { waitedMs: observedMs, hp,
          reason: unknown ? occupancy.reason : 'teammate-in-combat' };
        delay = progressed ? TEAMMATE_POLL_MS : Math.min(8000, delay * 2, TEAMMATE_NO_PROGRESS_MS - observedMs);
      } catch (error) {
        if (error.battlefieldEnded || this.signal.aborted || error.stopped) throw error;
        return { reason: 'observer-read-failed', message: error.message, hp, waitedMs: observedMs };
      } finally {
        session?.close();
      }
    }
  }

  async waitForTargetTurn(sessionRef, targetId, hp, reason, evidence) {
    const { battlefieldId } = sessionRef.current;
    const legion = this.record.legionId;
    this.diagnostic?.record('occupation.teammate.wait', { buildingId: targetId, hp, reason, evidence });
    sessionRef.current.close();
    sessionRef.current = null;
    const observation = await this.coordinator.observeTarget(battlefieldId, legion, targetId,
      () => this.observeBusyTarget(battlefieldId, legion, targetId, hp));
    this.check();
    if (observation.retry) {
      sessionRef.current = await this.open();
      return true;
    }
    const error = observation.reason === 'observer-read-failed'
      ? `目标 ${targetId} 观察读取失败，保留原目标：${observation.message}`
      : `目标 ${targetId} 累计观察 30 秒未见进展（${observation.reason}），保留原目标`;
    this.save({ state: 'teammate_pending', error });
    this.diagnostic?.record('occupation.teammate.timeout', { buildingId: targetId, ...observation });
    return false;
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
      if (rec.blocked) return { status: 'blocked' };
    }
    if (this.record.capturePending) {
      const { buildingId, previousOwner } = this.record.capturePending;
      return this.confirmOccupation(sessionRef.current, buildingId, previousOwner);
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
      this.handledThisRun.add(targetId);
      this.save({ state: 'occupied', target: null, capturePending: null, marchIntentAt: null, marchStartedAt: null, marchAccepted: false });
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

    while (roundsOnThisTarget < this.maxRoundsPerTarget) {
      this.check();
      const session = sessionRef.current;

      const groupStop = this.coordinator.isTargetStoppedForGroup(session.battlefieldId, this.record.legionId, targetId);
      if (groupStop === 'blocked') {
        this.coordinator.releaseTarget(session.battlefieldId, this.record.legionId, targetId, session.roleCodeId);
        this.save({ state: 'blocked', blockedTargets: [...new Set([...(this.record.blockedTargets || []), targetId])],
          error: `同团已确认目标 ${targetId} 受阻` });
        return { status: 'blocked', reselectable: true, reason: 'group-target-blocked' };
      }
      if (groupStop === 'occupied') {
        this.handledThisRun.add(targetId);
        this.save({ state: 'occupied', target: null, capturePending: null, marchIntentAt: null, marchStartedAt: null, marchAccepted: false });
        return { status: 'occupied' };
      }
      if (groupStop === 'pending') {
        const group = this.coordinator.getGroup(session.battlefieldId, this.record.legionId);
        return this.confirmOccupation(session, targetId, group.pendingCaptures.get(targetId));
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
        return this.confirmOccupation(activeSession, targetId, this.record.target.belongsLegionId);
      }
      const tileForCheck = bBefore.exists
        ? { id: targetId, type: bBefore.type, belongsLegionId: bBefore.belongsLegionId, liveConfirmed: true }
        : null;
      if (!saltTestTargetLegal(tileForCheck, this.record.legionId)) {
        this.coordinator.releaseTarget(activeSession.battlefieldId, this.record.legionId, targetId, activeSession.roleCodeId);
        this.save({ state: 'blocked', error: `目标 ${targetId} 已不满足合法攻击条件` });
        return { status: 'blocked', reselectable: true, reason: 'target-no-longer-legal' };
      }
      if (bBefore.hP == null) {
        this.save({ state: 'blocked', error: `目标 ${targetId} 缺少服务器 HP 字段，失败关闭停止攻击` });
        return { status: 'blocked', reselectable: false, reason: 'building-hp-missing' };
      }
      if (bBefore.hP === 0) {
        return this.confirmOccupation(activeSession, targetId, this.record.target.belongsLegionId ?? bBefore.belongsLegionId);
      }

      const occupancy = this.coordinator.inspectOccupancy(activeSession.battlefieldId, this.record.legionId,
        targetId, activeSession.snapshot, this.occupancyOptions);
      if (occupancy.blocked && !occupancy.waitForTeammate && !temporaryOccupancy.has(occupancy.reason)) {
        const targetLevelBlock = [
          'other-legion-occupant-detected',
          'other-legion-in-building-field',
        ].includes(occupancy.reason);
        if (targetLevelBlock) {
          this.coordinator.blockTarget(activeSession.battlefieldId, this.record.legionId, targetId, activeSession.roleCodeId);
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
      const permit = occupancy.blocked
        ? { granted: false, reason: occupancy.reason, evidence: occupancy.evidence }
        : this.coordinator.tryAcquireAttackPermit(activeSession.battlefieldId, this.record.legionId,
          targetId, activeSession.roleCodeId, bBefore.hP);
      if (!permit.granted) {
        if (permit.reason === 'target-verification-pending') {
          this.save({
            state: 'attack_unknown',
            error: `同军团目标 ${targetId} 存在待核验攻击，已冻结后续攻击`,
          });
          return { status: 'attack_unknown' };
        }
        const group = this.coordinator.getGroup(activeSession.battlefieldId, this.record.legionId);
        const actor = group.inFlightAttacks.get(targetId)?.values().next().value;
        if (permit.reason === 'teammate-queued' || (group.accounts.has(actor)
          && ['teammate-in-combat', 'teammate-attacking'].includes(permit.reason))) {
          this.diagnostic?.record('occupation.turn.wait', { buildingId: targetId, actor });
          activeSession.close();
          sessionRef.current = null;
          await this.coordinator.waitForTurn(group, targetId, activeSession.roleCodeId, this.signal);
          sessionRef.current = await this.open();
          continue;
        }
        if (permit.reason === 'teammate-in-combat' || permit.reason === 'teammate-attacking'
          || temporaryOccupancy.has(permit.reason)) {
          this.coordinator.leaveTurn(group, targetId, activeSession.roleCodeId);
          if (!(await this.waitForTargetTurn(sessionRef, targetId, bBefore.hP, permit.reason, permit.evidence))) {
            return { status: 'teammate_pending' };
          }
          continue;
        }
        if (['already-occupied', 'capture-pending', 'hp-zero', 'target-blocked'].includes(permit.reason)) {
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
          previousOwner: bBefore.belongsLegionId,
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
              state: 'failed',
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
          this.freezeAttack(activeSession, 'attack_unknown', `第 ${round} 轮攻击响应不明：${error.message}`);
          return { status: 'attack_unknown', error };
        }

        const rec = await this.reconcilePendingAttack(activeSession, false);
        if (!rec.resolved) return { status: 'attack_unknown' };
        if (rec.dead) return { status: 'dead' };
        if (rec.blocked) return { status: 'blocked' };
        if (this.record.capturePending) {
          return await this.confirmOccupation(activeSession, targetId, this.record.capturePending.previousOwner);
        }
        roundsOnThisTarget++;
      } finally {
        if (this.record.pendingAttack?.targetId === targetId) {
          this.coordinator.markTargetVerificationPending(activeSession.battlefieldId, this.record.legionId, targetId, {
            roleCodeId: activeSession.roleCodeId,
            reason: this.record.frozenTarget?.reason || 'unresolved-attack-intent',
            round: this.record.pendingAttack.round,
          });
        }
        this.coordinator.releaseAttackPermit(
          activeSession.battlefieldId,
          this.record.legionId,
          targetId,
          activeSession.roleCodeId,
        );
      }
    }

    this.save({ state: 'round_limit', finishReason: `本目标已达到本次 ${this.maxRoundsPerTarget} 轮上限` });
    return { status: 'round_limit' };
  }

  /**
   * 单账号完整运行入口：支持占领成功后自动选择下一目标，以及目标级受阻后受限重选。
   */
  async run() {
    let completedTargets = this.handledThisRun.size;
    let blockedReselects = 0;
    const sessionRef = { current: null };
    try {
      while (completedTargets < this.maxTargets) {
        try {
          this.check();
          sessionRef.current ??= await this.open();
          if (this.record.state === 'dead') return;

          const prep = await this.prepareAndMarch(sessionRef.current);
          if (prep.done) return;

          const deadlineMs = computeMarchCheckDeadlineMs(this.record);
          const remainingWait = deadlineMs - this.now();
          if (remainingWait > 2000 && !this.record.pendingAttack && !this.record.capturePending) {
            await this.sleepReleasingSession(sessionRef, remainingWait);
          }

          const targetId = this.record.target?.buildingId;
          const group = this.coordinator.getGroup(this.record.battlefieldId, this.record.legionId);
          let result;
          try {
            result = await this.occupyTarget(sessionRef);
          } finally {
            this.coordinator.leaveTurn(group, targetId, this.record.roleCodeId);
          }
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
              capturePending: null, pendingAcceleration: null,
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
          if (error.battlefieldEnded) {
            if (this.record) this.save({ state: 'ended', error: null, finishReason: error.message });
            return;
          }
          if (this.signal.aborted || error.stopped) {
            if (this.record && this.record.state !== 'dead') {
              this.save({
                state: this.record.pendingAttack ? 'attack_unknown' : 'stopped',
                error: '盐场测试已停止；已保留完整恢复记录',
              });
            }
            return;
          }
          const attempts = this.record?.attempts ?? 0;
          if (this.record) this.save({ error: error.message, entryFailures: this.entryFailures });
          if (!this.record || error.uncertain || error.entryExhausted || attempts >= MAX_ATTEMPTS) {
            if (this.record) {
              const nextState = this.record.pendingAttack || (this.record.marchIntentAt && !this.record.marchAccepted)
                ? 'attack_unknown'
                : 'failed';
              this.save({ state: nextState });
              if (this.record.legionId != null) {
                this.coordinator.markRoleFailed(this.record.battlefieldId, this.record.legionId, this.record.roleCodeId);
              }
            } else {
              this.onUpdate({ tokenId: this.tokenId, state: 'failed', attempts, entryFailures: this.entryFailures, error: error.message });
            }
            return;
          }
          if (this.record) this.save({ attempts: attempts + 1 });
        }
        sessionRef.current?.close();
        sessionRef.current = null;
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
    } finally {
      sessionRef.current?.close();
    }
  }
}

export async function runSaltTestBatch(runners, signal, options = {}) {
  const coordinator = options.coordinator || new SaltTestCoordinator({
    occupancyOptions: options.occupancyOptions || {},
    diagnostic: options.diagnostic || null,
  });
  for (const runner of runners) runner.coordinator = coordinator;

  const prepared = [];
  for (const runner of runners) {
    if (signal.aborted) break;
    let session;
    try {
      session = await runner.open();
      if (runner.record.state === 'dead') continue;
      if (!(await runner.prepareAndMarch(session)).done) prepared.push(runner);
    } catch (error) {
      if (error.battlefieldEnded && runner.record) {
        runner.save({ state: 'ended', finishReason: error.message, error: null });
        continue;
      }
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
        runner.onUpdate({ tokenId: runner.tokenId, state: 'failed', attempts: 0, entryFailures: runner.entryFailures, error: error.message });
      }
    } finally {
      session?.close();
    }
  }

  if (signal.aborted) return coordinator;

  const runnersByLegion = new Map();
  for (const runner of prepared) {
    const rec = runner.record;
    if (!rec) continue; // prepareAndMarch already decided whether this record needs a second stage.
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
