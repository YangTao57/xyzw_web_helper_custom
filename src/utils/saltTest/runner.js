import { abortError, wait } from '../saltField/runner.js';
import {
  ATTACK_INTERVAL_MS,
  DEFAULT_SALT_TEST_MAX_TARGETS,
  SALT_TEST_PHASES,
  saltTestPhaseAt,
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
  firstMarchStarted,
  compareTargetPriority,
  idOfPosition,
  targetPriorityKey,
  readBuildingState,
  normalizePosition,
  samePosition,
  saltTestTargetLegal,
  saltTestPendingKind,
} from './model.js';
import { computeMarchCheckDeadlineMs, inspectOwnMarch, tryAccelerateMarch } from './accelerator.js';
import { SaltTestCoordinator } from './coordinator.js';

// SALT_TEST_V8_20261219_P4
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
    maxTargets = DEFAULT_SALT_TEST_MAX_TARGETS,
    maxRoundsPerTarget = 120,
    arrivalPollTimeoutMs = 60000,
    captureConfirmTimeoutMs = 20000,
    releaseConnectionDuringCooldown = true,
    slotQueue = null,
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
      slotQueue,
      occupancyOptions,
    });
    this.record = null;
    this.capturesThisRun = new Set();
    this.handledThisRun = new Set();
    // Independent of persisted attackRound / the 50-entry history window.
    this.batch = { batchHitCount: 0, batchRequestCount: 0, batchRecoveredHits: 0,
      batchObservedCount: 0, batchYieldCount: 0, batchFinished: false };
    this.hitsByTarget = new Map();
    this.attemptedTargets = new Set();
    this.recoveredTargets = new Set();
    this.confirmedThisBatch = new Set();
    this.firstHitWaited = new Set();
    this.peers = [];
    this.reusedSessions = new WeakSet();
    this.entryFailures = 0;
    this.lastObservedState = null;
  }

  check() {
    if (this.signal.aborted) throw abortError();
  }

  batchStats() {
    const observedOnly = [...this.confirmedThisBatch].filter(id =>
      !this.attemptedTargets.has(id) && !this.recoveredTargets.has(id));
    return { ...this.batch, batchOccupiedCount: this.capturesThisRun.size, batchHandledCount: this.handledThisRun.size,
      batchHitTargetCount: this.hitsByTarget.size, batchObserveOnlyCount: observedOnly.length };
  }

  reportRow() {
    return { ...this.record, ...this.batchStats() };
  }

  slotPriority() {
    const r = this.record;
    return {
      pending: Boolean(r && saltTestPendingKind(r)),
      // Only a scheduling hint. Arrival and ownership always need a fresh personal read.
      arrival: Boolean(r?.target && r.marchAccepted && computeMarchCheckDeadlineMs(r) <= this.now()),
      hits: this.batch.batchHitCount,
      targetHits: this.hitsByTarget.get(r?.target?.buildingId) || 0,
    };
  }

  save(changes, batchChanges = null, afterSave = null) {
    const next = { ...this.record, ...changes, updatedAt: this.now() };
    this.records.save(next);
    Object.assign(this.record, next);
    if (batchChanges) Object.assign(this.batch, batchChanges);
    afterSave?.();
    this.onUpdate(this.reportRow());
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
    let transportOnly = !this.record;
    while (!session) {
      this.check();
      entryAttempts++;
      try {
        session = await this.connect(this.tokenId, this.signal, this.record?.roleCodeId, this.slotPriority());
      } catch (error) {
        this.entryFailures++;
        transportOnly &&= error.entryUnavailable === true && !error.serverRejected;
        this.diagnostic?.record('entry.failed', { attempt: entryAttempts, totalFailures: this.entryFailures, message: error.message });
        if (error.uncertain || error.stopped || error.battlefieldEnded || this.signal.aborted) throw error;
        if (entryAttempts >= MAX_ATTEMPTS) throw Object.assign(error, { entryExhausted: true, transportOnly });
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
          observation: session.fullObservation,
        });
      }
      // The accelerator also performs authoritative reads directly on its own session.
      const refresh = session.refresh.bind(session);
      session.refresh = async (...args) => {
        const role = await refresh(...args);
        this.publishFull(session, role);
        return role;
      };
      return session;
    } catch (error) {
      session.close();
      throw error;
    }
  }

  publishFull(session, role) {
    assertBattlefieldActive(session.snapshot);
    if (this.record.legionId != null && role?.legionID != null && Number(role.legionID) !== Number(this.record.legionId)) {
      throw Object.assign(new Error('刷新后本人军团身份变化，停止本号'), { uncertain: true });
    }
    const group = this.coordinator.getGroup(session.battlefieldId, this.record.legionId);
    const frame = session.fullObservation;
    if (!this.coordinator.validObservation(group, session.roleCodeId, frame)) {
      this.diagnostic?.record('battlefield.shared.identity-conflict', { battlefieldId: session.battlefieldId,
        legionId: this.record.legionId, roleCodeId: session.roleCodeId, reason: 'incomplete-personal-frame' });
      throw Object.assign(new Error('本号完整战场快照或角色归属未核实，停止操作'), { uncertain: true });
    }
    this.coordinator.updateShared(group, session.roleCodeId, frame);
  }

  async fresh(session) {
    this.check();
    const initial = session.takeInitialRole?.();
    const role = initial || await session.refresh();
    if (initial) this.publishFull(session, initial);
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

  async discover(session) {
    if (this.record.state === 'dead') return null;
    const current = await this.fresh(session);
    const death = await this.checkRoleDeath(session, current, this.record.deathBaseline);
    if (death.dead) return null;
    if (this.record.initialTargetAssignment || this.record.firstMarchCompletedBeforeV8 || firstMarchStarted(this.record)) {
      if (!this.record.initialTargetAssignment && !this.record.firstMarchCompletedBeforeV8) {
        this.save({ firstMarchCompletedBeforeV8: true });
      }
      return 'resume';
    }
    // Deployment is the existing confirmed operation that moves a watching role to its camp.
    // No march, speedup or attack is issued during discovery.
    const role = await this.ensureTeamReady(session, death.role);
    if (!role) return null;
    const idle = await this.waitForMarchIdle(session, role);
    if (!idle) return null;
    return 'allocate';
  }

  invalidateInitial(targetId, reason) {
    const old = this.record.initialTargetAssignment;
    if (!old || old.invalidatedAt != null) return;
    this.save({ initialTargetAssignment: { ...old, invalidatedAt: this.now(), reason } });
    this.diagnostic?.record('allocation.assignment.invalidated', { battlefieldId: this.record.battlefieldId,
      legionId: this.record.legionId, roleCodeId: this.record.roleCodeId, allocationId: old.allocationId,
      buildingId: targetId, reason });
  }

  // 已发出的行军保留加速时段。后半场的驻守核验也覆盖前半场出发、此时才到达的账号。
  currentOccupancyOptions() {
    return this.record?.marchPhase === 'late' || saltTestPhaseAt(this.now()) === 'late'
      ? { ...this.occupancyOptions, requireClearGarrison: true } : this.occupancyOptions;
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
      const group = this.coordinator.getGroup(session.battlefieldId, this.record.legionId);
      const building = readBuildingState(group.sharedBattlefield ?? session.snapshot, this.record.frozenTarget.buildingId);
      if (building.belongsLegionId === this.record.legionId) {
        this.save({ state: 'occupation_pending', capturePending: { buildingId: this.record.frozenTarget.buildingId,
          previousOwner: this.record.target?.belongsLegionId } });
        return { done: false, readyForOccupy: true };
      } else {
        this.save({ state: 'blocked', error: '连续无扣血的目标仍待核验' });
        return { done: true, reason: 'blocked' };
      }
    }
    const recoveringMarch = this.record.target && (this.record.marchAccepted || this.record.legacyMarchUnverified
      || ['submitting', 'marching', 'accelerating', 'waiting_arrival'].includes(this.record.state));
    if (this.record.marchIntentAt != null || recoveringMarch) {
      if (recoveringMarch && this.record.marchIntentAt == null && !this.record.marchAccepted && !this.record.legacyMarchUnverified) {
        this.save({ legacyMarchUnverified: true });
      }
      if (arrived(role, this.record.target)) {
        this.save({
          legacyMarchUnverified: false,
          state: 'ready',
          marchStartedAt: this.record.marchStartedAt || this.now(),
          marchAccepted: true,
        });
        return { done: false, readyForOccupy: true };
      }
      if (role?.state === 'march') {
        const march = inspectOwnMarch(session.snapshot, session.roleCodeId, null, this.now(), this.record);
        if (!this.record.marchAccepted && !march.found) {
          throw Object.assign(new Error('未确认目标对应的本人行军，保留原意图并停止重发'), { uncertain: true });
        }
        this.save({
          legacyMarchUnverified: false,
          marchId: march.marchId ?? this.record.marchId,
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
      const group = this.coordinator.getGroup(session.battlefieldId, this.record.legionId);
      const view = group.sharedBattlefield || session.snapshot;
      const selectionPhase = saltTestPhaseAt(this.now());
      const original = this.record.initialTargetAssignment;
      const initial = original && (original.invalidatedAt != null || original.dispatchedAt == null);
      let preferredId = initial && original.invalidatedAt == null ? original.buildingId : group.roleTargets.get(session.roleCodeId);
      if (preferredId && group.pendingVerificationTargets.has(preferredId)) {
        const state = this.isPeerFreeze(group, preferredId) ? 'teammate_frozen' : 'attack_unknown';
        this.save({ state, error: '已分配据点仍有待核验攻击，保留原目标' });
        return { done: true, reason: 'verification_pending' };
      }
      if (initial) {
        if (!group.strongholdId || group.strongholdId !== original.strongholdId
          || idOfPosition(role.position) !== group.strongholdId) {
          this.save({ state: 'idle_pending', error: '首次行军前未确认原大本营及本人位置，保留分配' });
          return { done: true, reason: 'stronghold-unconfirmed' };
        }
        if (preferredId) {
          const tile = readBuildingState(view, preferredId);
          const occupancy = this.coordinator.inspectOccupancy(session.battlefieldId, this.record.legionId,
            preferredId, view, this.currentOccupancyOptions());
          const foreign = ['other-legion-occupant-detected', 'other-legion-in-building-field'].includes(occupancy.reason);
          const removed = view.buildingData?.[preferredId] === null && !readBuildingState(session.snapshot, preferredId).exists;
          if (foreign) this.coordinator.blockTarget(session.battlefieldId, this.record.legionId, preferredId, session.roleCodeId);
          if (removed || group.blockedTargets.has(preferredId) || group.batchCaptures.has(preferredId)
            || tile.belongsLegionId === this.record.legionId
            || (original.previousOwner != null && tile.belongsLegionId > 0 && tile.belongsLegionId !== original.previousOwner)) {
            this.invalidateInitial(preferredId, 'confirmed-owner-or-block');
            this.coordinator.releaseTarget(session.battlefieldId, this.record.legionId, preferredId, session.roleCodeId);
            this.save({ excluded: [...new Set([...this.record.excluded, preferredId])] });
            preferredId = null;
          }
        }
      }
      const selection = this.coordinator.selectTarget({
        battlefieldId: session.battlefieldId, legionId: this.record.legionId, role,
        snapshot: view, roleCodeId: session.roleCodeId, excluded: this.record.excluded,
        preferredId, requirePreferred: Boolean(initial && preferredId),
        selectionPhase, personalSnapshot: session.snapshot,
      });

      if (!selection.target) {
        if (lastRejectionError) {
          this.save({ state: 'failed', error: lastRejectionError.message });
          return { done: true, reason: 'march-rejected' };
        }
        const hasBlocked = selection.blockedCandidates.length > 0 || selection.crossLegionConflicts.length > 0;
        const reason = hasBlocked
          ? `全部候选据点均被其他俱乐部驻守、缺HP、无法核验或跨军团冲突（已拦截 ${selection.blockedCandidates.length + selection.crossLegionConflicts.length} 个）`
          : '未找到动态地图确认且合法的可达目标据点';
        const captured = this.confirmedThisBatch.size || this.capturesThisRun.size;
        const state = hasBlocked ? 'blocked' : captured ? 'occupied' : 'no_target';
        this.save({ state, error: state === 'occupied' ? null : reason,
          finishReason: hasBlocked ? reason : '当前已无可达的未占领候选' });
        return { done: true, reason: hasBlocked ? 'blocked' : 'no-target' };
      }

      const target = selection.target;
      // A shared decision still needs a route and occupancy check on this socket's fresh frame.
      const own = this.coordinator.candidatesFor({ ...this.record, role, snapshot: session.snapshot,
        preferredId: target.buildingId, selectionPhase }).eligible.find(t => t.buildingId === target.buildingId);
      if (!own || own.belongsLegionId !== target.belongsLegionId) {
        this.save({ state: 'idle_pending', error: '本人战场数据尚未确认已分配目标及路线，保留目标' });
        return { done: true, reason: 'route-unconfirmed' };
      }
      Object.assign(target, own);
      if (initial) {
        const current = this.record.initialTargetAssignment;
        let assignment = current;
        if (current.invalidatedAt != null || current.buildingId !== target.buildingId
          || (current.selectionPhase ?? 'early') !== selectionPhase) {
          assignment = { selectionPhase, allocationVersion: 8, allocationId: current.allocationId, strongholdId: current.strongholdId,
            buildingId: target.buildingId, priorityKey: targetPriorityKey(target), previousOwner: target.belongsLegionId,
            candidateIds: selection.eligible.filter(t => !compareTargetPriority(t, target)).map(t => t.buildingId),
            assignedAt: this.now(), reason: 'rebalanced', priorBuildingId: current.buildingId };
          this.save({ initialTargetAssignment: assignment });
          this.diagnostic?.record('allocation.assignment.rebalanced', { ...assignment, battlefieldId: session.battlefieldId,
            legionId: this.record.legionId, roleCodeId: session.roleCodeId, counts: Object.fromEntries(
              [...group.claims].map(([id, claims]) => [id, claims.size])) });
        }
      }
      // 时段以本次行军意图为准。选点与发出之间跨界时先重新选点，不重复发送。
      const marchIntentAt = this.now();
      if (saltTestPhaseAt(marchIntentAt) !== selectionPhase) {
        this.coordinator.releaseTarget(session.battlefieldId, this.record.legionId, target.buildingId, session.roleCodeId);
        if (initial) this.invalidateInitial(target.buildingId, 'phase-changed-before-dispatch');
        continue;
      }
      const policy = SALT_TEST_PHASES[selectionPhase];
      const dispatched = initial ? { initialTargetAssignment: { ...this.record.initialTargetAssignment,
        dispatchedAt: marchIntentAt } } : {};
      if (arrived(role, target)) {
        this.save({
          ...dispatched,
          target,
          state: 'ready',
          marchIntentAt,
          marchPhase: selectionPhase,
          accelerationMaxAttempts: 0,
          marchStartedAt: marchIntentAt,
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
        ...dispatched,
        target,
        state: 'submitting',
        pendingAcceleration: null,
        zeroHpRounds: 0,
        marchIntentAt,
        marchPhase: selectionPhase,
        accelerationMaxAttempts: policy.maxAccelerations,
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
        marchPhase: selectionPhase,
        maxAttempts: policy.maxAccelerations,
        minCheckMs: policy.minCheckMs,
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
          if (initial) this.invalidateInitial(target.buildingId, 'server-rejected');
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
    this.save({ state: 'attack_unknown',
      pendingAttack: pending.settlementVersion === 8 ? { ...pending, requirePersonalEvidence: true } : pending,
      frozenTarget: { buildingId: pending.targetId, reason,
      roleCodeId: session.roleCodeId, round: pending.round, at: this.now() }, error: message });
    this.diagnostic?.record('occupation.attack.unknown', { buildingId: pending.targetId,
      roleCodeId: session.roleCodeId, round: pending.round, reason, message, requiresVerification: true });
  }

  async waitForAttackSettlement(session, targetId, hpBefore, beforeCounters, intent = {}) {
    const pending = { ...intent, aBBefore: beforeCounters.aB, dBefore: beforeCounters.d };
    const end = this.now() + SETTLEMENT_TIMEOUT_MS;
    let polls = 0;
    while (true) {
      const afterRole = await this.fresh(session);
      const group = this.coordinator.getGroup(session.battlefieldId, this.record.legionId);
      const bAfter = readBuildingState(group.sharedBattlefield ?? session.snapshot, targetId);
      if (pending.settlementVersion === 8 && !pending.requirePersonalEvidence) {
        if (group.targets.get(targetId)?.peakInFlight > 1) pending.requirePersonalEvidence = true;
      }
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
        { aB: pending.aBBefore, d: pending.dBefore }, { ...pending,
          requirePersonalEvidence: pending.requirePersonalEvidence || (reconciled && pending.settlementVersion === 8) });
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
    // Recovered intents from a previous run have their own counter. Persist
    // first so a failed write never advances this batch's hit count.
    const counter = reconciled ? 'batchRecoveredHits' : 'batchHitCount';
    this.save(changes, proof.hit ? { [counter]: this.batch[counter] + 1 } : null, () => {
      if (reconciled) this.recoveredTargets.add(pending.targetId);
      else if (proof.hit) this.hitsByTarget.set(pending.targetId, (this.hitsByTarget.get(pending.targetId) || 0) + 1);
    });
    this.coordinator.clearTargetVerificationPending(session.battlefieldId, this.record.legionId, pending.targetId, session.roleCodeId);
    if (freeze) {
      this.coordinator.markTargetVerificationPending(session.battlefieldId, this.record.legionId, pending.targetId,
        { roleCodeId: session.roleCodeId, reason: freeze.reason, round: pending.round });
    }
    if (proof.hit) this.coordinator.recordAttackProgress(session.battlefieldId, this.record.legionId, pending.targetId, bAfter.hP);
    void this.records.archiveRound?.({ id: `${session.battlefieldId}:${session.roleCodeId}:${pending.round}:${pending.requestAt}`,
      battlefieldId: session.battlefieldId, roleCodeId: session.roleCodeId, legionId: this.record.legionId, ...entry });
    this.diagnostic?.record('occupation.attack.settled', { battlefieldId: session.battlefieldId, legionId: this.record.legionId,
      roleCodeId: session.roleCodeId, buildingId: pending.targetId, ...entry });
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
      const shared = this.coordinator.getGroup(session.battlefieldId, this.record.legionId).sharedBattlefield;
      lastBuilding = readBuildingState(shared || session.snapshot, buildingId);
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
        this.confirmedThisBatch.add(buildingId);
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
        this.coordinator.finishCapture(session.battlefieldId, this.record.legionId, buildingId, true);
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
   * 冷却等待期间释放连接槽位，避免在 maxActive 较小时饿死同军团或其他军团账号。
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

  // Hand off only after a durable terminal step. Never suspend an outstanding
  // personal request. This decision does not depend on the remaining cooldown.
  yieldSlot(sessionRef, targetId, reason) {
    const r = this.record;
    const waiting = this.slotQueue?.waiting || 0;
    if ((!waiting && reason !== 'first-hit') || !sessionRef.current || this.signal.aborted
      || saltTestPendingKind(r) || !['ready', 'occupied'].includes(r.state)) return false;
    // After everyone has participated, reuse a socket for at most one more
    // step. Never pass a waiting recovery, a first hit or an aged ticket.
    const movingOn = reason === 'next-target';
    if (reason !== 'first-hit' && !this.reusedSessions.has(sessionRef.current) && this.batch.batchHitCount
      && this.slotQueue?.canReuse?.(this.batch.batchHitCount, movingOn)
      && this.peers.every(p => p.batch.batchFinished || p.batch.batchHitCount > 0)
      && (movingOn || computeAttackCooldownMs(r, this.now(), this.attackIntervalMs) < 2000)) {
      this.reusedSessions.add(sessionRef.current);
      this.diagnostic?.record('account.slot.reused', { buildingId: targetId, reason, waiting });
      return false;
    }
    sessionRef.current.close();
    sessionRef.current = null;
    this.batch.batchYieldCount++;
    this.diagnostic?.record('account.slot.yield', { buildingId: targetId, reason, waiting,
      hits: this.batch.batchHitCount, cooldownMs: computeAttackCooldownMs(r, this.now(), this.attackIntervalMs) });
    return true;
  }

  // Never reserve HP on behalf of a peer. Allow one bounded, disconnected
  // wait per actor and target, only for verified marches to this same tile.
  firstHitWait(targetId, hp) {
    if (!this.slotQueue || !this.batch.batchHitCount || this.firstHitWaited.has(targetId)) return 0;
    const now = this.now();
    const assigned = this.peers.filter(p => !p.batch.batchFinished && p.targetId === targetId);
    if (hp > assigned.length && !this.hitsByTarget.has(targetId)) return 0;
    return assigned.filter(p => !p.batch.batchHitCount && p.dueBy(now + 2 * ATTACK_INTERVAL_MS)).length;
  }

  async resumeAfterRotation(sessionRef, targetId, waitMs) {
    this.check();
    if (waitMs > 0) await this.sleep(waitMs, this.signal);
    const resumed = await this.open();
    sessionRef.current = resumed;
    if (this.record.target?.buildingId !== targetId || !this.record.marchAccepted || saltTestPendingKind(this.record)) {
      throw Object.assign(new Error('轮换后目标或未决状态已变化，停止续攻'), { uncertain: true });
    }
    const check = await this.checkRoleDeath(resumed, await this.fresh(resumed), this.record.deathBaseline);
    if (check.dead) return { status: 'dead' };
    if (!arrived(check.role, this.record.target)) {
      this.save({ state: 'idle_pending', error: '轮换后本人尚未确认在目标空闲，保留行军记录' });
      return { status: 'idle_pending' };
    }
    return null;
  }

  isPeerFreeze(group, targetId) {
    const me = String(this.record.roleCodeId);
    const owners = group.pendingVerificationTargets.get(targetId);
    return Boolean(owners?.size && !owners.has(me) && !saltTestPendingKind(this.record)
      && !group.inFlightAttacks.get(targetId)?.has(me));
  }

  async canLeaveFrozenPoint(session, group, targetId) {
    if (this.handledThisRun.size + 1 >= this.maxTargets || !this.record.marchAccepted) return false;
    const check = await this.checkRoleDeath(session, await this.fresh(session), this.record.deathBaseline);
    if (check.dead || !arrived(check.role, this.record.target) || !this.isPeerFreeze(group, targetId)
      || group.inFlightAttacks.get(targetId)?.size || group.pendingCaptures.has(targetId)
      || !group.sharedBattlefield || group.batchCaptures.has(targetId)) return false;
    const selectionPhase = saltTestPhaseAt(this.now());
    const candidates = snapshot => this.coordinator.candidatesFor({ ...this.record, role: check.role, selectionPhase,
      snapshot, excluded: [...(this.record.excluded || []), targetId] }).eligible;
    const local = candidates(session.snapshot);
    return candidates(group.sharedBattlefield).some(t => local.some(c =>
      c.buildingId === t.buildingId && c.belongsLegionId === t.belongsLegionId));
  }

  async waitForAttackCapacity(sessionRef, group, targetId) {
    const session = sessionRef.current;
    session.close();
    sessionRef.current = null;
    await this.coordinator.waitForTurn(group, targetId, session.roleCodeId, this.signal);
    sessionRef.current = await this.open();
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
        const occupancy = this.coordinator.inspectOccupancy(field, legion, targetId, session.snapshot, this.currentOccupancyOptions());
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

    this.save({ state: 'ready', error: null });

    let roundsOnThisTarget = 0;

    while (roundsOnThisTarget < this.maxRoundsPerTarget) {
      this.check();
      const session = sessionRef.current;

      const group = this.coordinator.getGroup(session.battlefieldId, this.record.legionId);
      const groupStop = this.coordinator.isTargetStoppedForGroup(session.battlefieldId, this.record.legionId, targetId, session.roleCodeId);
      if (groupStop === 'blocked') {
        this.coordinator.releaseTarget(session.battlefieldId, this.record.legionId, targetId, session.roleCodeId);
        this.save({ state: 'blocked', blockedTargets: [...new Set([...(this.record.blockedTargets || []), targetId])],
          error: `同团已确认目标 ${targetId} 受阻` });
        return { status: 'blocked', reselectable: true, reason: 'group-target-blocked' };
      }
      if (groupStop === 'occupied') {
        // A FIFO waiter may have reconnected after moving, entering combat or dying.
        if (!arrived(session.role, this.record.target)) {
          const result = await this.waitUntil(session, r => arrived(r, this.record.target),
            this.arrivalPollTimeoutMs, 'march.arrival.check');
          if (result.dead) return { status: 'dead' };
          continue;
        }
        this.coordinator.releaseTarget(session.battlefieldId, this.record.legionId, targetId, session.roleCodeId);
        this.handledThisRun.add(targetId);
        this.confirmedThisBatch.add(targetId);
        this.save({ state: 'occupied', target: null, capturePending: null, marchIntentAt: null, marchStartedAt: null, marchAccepted: false },
          { batchObservedCount: this.batch.batchObservedCount + 1 });
        this.diagnostic?.record('occupation.teammate.capture.observed', { battlefieldId: session.battlefieldId,
          legionId: this.record.legionId, roleCodeId: session.roleCodeId, buildingId: targetId,
          pendingOwners: group.pendingVerificationTargets.get(targetId)?.size ?? 0 });
        return { status: 'occupied' };
      }
      if (groupStop === 'pending') {
        return this.confirmOccupation(session, targetId, group.pendingCaptures.get(targetId));
      }
      if (groupStop === 'settling') {
        this.diagnostic?.record('occupation.teammate.settlement.wait', { battlefieldId: session.battlefieldId,
          legionId: this.record.legionId, roleCodeId: session.roleCodeId, buildingId: targetId });
        await this.waitForAttackCapacity(sessionRef, group, targetId);
        continue;
      }
      if (groupStop === 'verification_pending') {
        if (this.isPeerFreeze(group, targetId)) {
          this.save({ state: 'teammate_frozen', error: '队友攻击未决，原点禁攻，本人没有未决攻击' });
          this.diagnostic?.record('occupation.teammate.frozen', { buildingId: targetId,
            owners: group.pendingVerificationTargets.get(targetId).size });
          return { status: 'teammate_frozen' };
        }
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
      if (counters(currentRole).aB == null) {
        this.save({ state: 'attack_unknown', error: '缺少本人攻击计数基线，暂停发攻' });
        return { status: 'attack_unknown' };
      }

      if (!arrived(currentRole, this.record.target)) {
        throw new Error(`角色状态(${currentRole?.state})或坐标已不在目标 ${targetId}，停止攻击`);
      }

      const shared = group.sharedBattlefield;
      const bBefore = readBuildingState(activeSession.snapshot, targetId);
      const publicTile = shared ? readBuildingState(shared, targetId) : bBefore;
      if (publicTile.belongsLegionId === this.record.legionId && bBefore.belongsLegionId !== this.record.legionId) {
        return this.confirmOccupation(activeSession, targetId, this.record.target.belongsLegionId);
      }
      if (this.record.target.belongsLegionId != null && [bBefore, publicTile].some(tile =>
        tile.belongsLegionId > 0 && tile.belongsLegionId !== this.record.legionId
        && tile.belongsLegionId !== this.record.target.belongsLegionId)) {
        this.coordinator.blockTarget(activeSession.battlefieldId, this.record.legionId, targetId, activeSession.roleCodeId);
        this.save({ state: 'blocked', blockedTargets: [...new Set([...(this.record.blockedTargets || []), targetId])],
          error: '目标最新归属已变为第三方，停止发攻并重选' });
        return { status: 'blocked', reselectable: true, reason: 'captured-by-other-legion' };
      }
      if (publicTile.exists && bBefore.belongsLegionId === this.record.legionId) {
        return this.confirmOccupation(activeSession, targetId, this.record.target.belongsLegionId);
      }
      const tileForCheck = bBefore.exists
        ? { id: targetId, type: bBefore.type, belongsLegionId: bBefore.belongsLegionId, liveConfirmed: true }
        : null;
      if (!saltTestTargetLegal(tileForCheck, this.record.legionId)
        || !saltTestTargetLegal({ ...publicTile, liveConfirmed: publicTile.exists }, this.record.legionId)) {
        this.coordinator.releaseTarget(activeSession.battlefieldId, this.record.legionId, targetId, activeSession.roleCodeId);
        this.save({ state: 'blocked', error: `目标 ${targetId} 已不满足合法攻击条件` });
        return { status: 'blocked', reselectable: true, reason: 'target-no-longer-legal' };
      }
      if (bBefore.hP == null || publicTile.hP == null || publicTile.belongsLegionId == null) {
        this.save({ state: 'blocked', error: `目标 ${targetId} 缺少服务器 HP 字段，失败关闭停止攻击` });
        return { status: 'blocked', reselectable: false, reason: 'building-hp-missing' };
      }
      if (bBefore.hP === 0 || publicTile.hP === 0) {
        this.diagnostic?.record('occupation.attack.hp-zero', { battlefieldId: activeSession.battlefieldId,
          legionId: this.record.legionId, roleCodeId: activeSession.roleCodeId, buildingId: targetId, hP: 0 });
        return this.confirmOccupation(activeSession, targetId, this.record.target.belongsLegionId ?? bBefore.belongsLegionId);
      }

      const occupancyOptions = this.currentOccupancyOptions();
      let occupancy = this.coordinator.inspectOccupancy(activeSession.battlefieldId, this.record.legionId,
        targetId, activeSession.snapshot, occupancyOptions);
      if (shared && !occupancy.blocked) occupancy = this.coordinator.inspectOccupancy(activeSession.battlefieldId,
        this.record.legionId, targetId, shared, occupancyOptions);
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
          error: `据点 ${targetId} 禁止攻击（${occupancy.reason}）`,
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

      // Act before obtaining a permit or recording a request. On return go
      // through fresh identity, location, occupation and HP checks again.
      const hp = Math.min(bBefore.hP, publicTile.hP);
      const contenders = occupancy.blocked ? 0 : this.firstHitWait(targetId, hp);
      if (contenders && this.yieldSlot(sessionRef, targetId, 'first-hit')) {
        this.firstHitWaited.add(targetId);
        const waitMs = 2 * ATTACK_INTERVAL_MS;
        this.diagnostic?.record('occupation.firstHit.yield', { buildingId: targetId, hp, contenders, waitMs });
        const stopped = await this.resumeAfterRotation(sessionRef, targetId, waitMs);
        if (stopped) return stopped;
        continue;
      }

      // 同步预留当前据点的一份 HP 容量。
      const permit = occupancy.blocked
        ? { granted: false, reason: occupancy.reason, evidence: occupancy.evidence }
        : this.coordinator.tryAcquireAttackPermit(activeSession.battlefieldId, this.record.legionId,
          targetId, activeSession.roleCodeId, Math.min(bBefore.hP, publicTile.hP),
          { round: (this.record.attackRound || 0) + 1, requestedAt: this.now(),
            requireClearGarrison: occupancyOptions.requireClearGarrison === true });
      if (!permit.granted) {
        if (permit.reason === 'cross-legion-target-conflict') {
          this.coordinator.releaseTarget(activeSession.battlefieldId, this.record.legionId, targetId, activeSession.roleCodeId);
          this.save({ state: 'blocked', blockedTargets: [...new Set([...(this.record.blockedTargets || []), targetId])],
            error: '目标据点存在其他军团的未完成认领' });
          return { status: 'blocked', reselectable: true, reason: permit.reason };
        }
        // A teammate may have frozen the target during our read. Re-evaluate the actor's status.
        if (permit.reason === 'target-verification-pending') continue;
        if (['remaining-hp-reserved', 'teammate-queued'].includes(permit.reason)) {
          this.diagnostic?.record('occupation.attack.capacity.wait', { battlefieldId: activeSession.battlefieldId,
            legionId: this.record.legionId, roleCodeId: activeSession.roleCodeId, buildingId: targetId,
            reason: permit.reason, hP: permit.effectiveHp, inFlightCount: permit.inFlightCount });
          await this.waitForAttackCapacity(sessionRef, group, targetId);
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
        this.save({ state: 'attack_unknown', error: `攻击许可待核验（${permit.reason}）` });
        return { status: 'attack_unknown' };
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
          settlementVersion: 8,
          requirePersonalEvidence: permit.assignedCount > 1 || permit.inFlightCount > 1,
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
          this.batch.batchRequestCount++;
          this.attemptedTargets.add(targetId);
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
          this.record.pendingAttack ? 'frozen' : this.record.state,
        );
      }

      if (roundsOnThisTarget < this.maxRoundsPerTarget && this.yieldSlot(sessionRef, targetId, 'settled')) {
        const stopped = await this.resumeAfterRotation(sessionRef, targetId,
          computeAttackCooldownMs(this.record, this.now(), this.attackIntervalMs));
        if (stopped) return stopped;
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
          if (!this.batchDiscovered) {
            const action = await this.discover(sessionRef.current);
            if (!action) return;
            if (action === 'allocate') {
              const group = this.coordinator.getGroup(this.record.battlefieldId, this.record.legionId);
              if (!this.coordinator.allocateInitial(group, [this]).length) return;
            }
            this.batchDiscovered = true;
          }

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
            if (completedTargets < this.maxTargets) this.yieldSlot(sessionRef, targetId, 'next-target');
            continue;
          }
          if (result.status === 'teammate_frozen') {
            if (blockedReselects >= MAX_BLOCKED_RESELECTS
              || !(await this.canLeaveFrozenPoint(sessionRef.current, group, targetId))) return;
            this.check();
            if (!this.isPeerFreeze(group, targetId)) return;
            this.handledThisRun.add(targetId);
            completedTargets++;
            this.coordinator.releaseTarget(this.record.battlefieldId, this.record.legionId, targetId, this.record.roleCodeId);
            this.diagnostic?.record('occupation.teammate.reselect', { buildingId: targetId, completedTargets });
          }
          if (result.status === 'teammate_frozen'
            || (result.status === 'blocked' && result.reselectable && blockedReselects < MAX_BLOCKED_RESELECTS)) {
            blockedReselects++;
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
              excluded: [...new Set([...(this.record.excluded || []), ...(this.record.blockedTargets || []),
                ...(result.status === 'teammate_frozen' ? [targetId] : [])])],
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
              const nextState = this.record.pendingAttack || this.record.legacyMarchUnverified || (this.record.marchIntentAt != null && !this.record.marchAccepted)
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
      if (this.record && !this.record.pendingAttack && !this.record.capturePending
        && !this.record.frozenTarget && !['teammate_pending', 'teammate_frozen', 'attack_unknown', 'idle_pending'].includes(this.record.state)) {
        const group = this.coordinator.getGroup(this.record.battlefieldId, this.record.legionId);
        const id = group.roleTargets.get(this.record.roleCodeId);
        if (id) this.coordinator.releaseTarget(this.record.battlefieldId, this.record.legionId, id, this.record.roleCodeId);
      }
      if (this.record) {
        this.batch.batchFinished = true;
        this.onUpdate(this.reportRow());
        this.diagnostic?.record('account.batch.finished', { ...this.batchStats(), state: this.record.state,
          pendingKind: saltTestPendingKind(this.record) });
      }
    }
  }
}

export async function runSaltTestBatch(runners, signal, options = {}) {
  const coordinator = options.coordinator || new SaltTestCoordinator({
    occupancyOptions: options.occupancyOptions || {},
    diagnostic: options.diagnostic || null,
    random: options.random ?? Math.random,
  });
  coordinator.batchTokens = new Set(runners.map(runner => runner.tokenId));
  for (const runner of runners) runner.coordinator = coordinator;

  const prepared = [];
  const initial = new Map();
  const restored = [];
  const incomplete = new Set();
  const trace = coordinator.diagnostic;
  trace?.record('allocation.discovery.start', { accounts: runners.length });
  for (const runner of runners) {
    if (signal.aborted) break;
    let session;
    try {
      session = await runner.open();
      const action = await runner.discover(session);
      const r = runner.record;
      trace?.record('allocation.discovery.completed', { battlefieldId: r.battlefieldId, legionId: r.legionId,
        roleCodeId: r.roleCodeId, position: session.role?.position, state: r.state, action });
      if (action === 'allocate') {
        const group = coordinator.getGroup(r.battlefieldId, r.legionId);
        if (!initial.has(group)) initial.set(group, []);
        initial.get(group).push(runner);
      } else if (action === 'resume') {
        prepared.push(runner);
        if (r.initialTargetAssignment) restored.push(runner);
      }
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
      // No socket ever reached the game entry read. All remaining participants still
      // require their own identity, saved freezes, a complete group frame and allocation.
      const isolated = !runner.record && error.entryExhausted && error.transportOnly && !error.uncertain;
      if (isolated) {
        runner.diagnostic?.record('allocation.discovery.isolated', { reason: 'transport-before-entry',
          attempts: runner.entryFailures });
      } else {
        incomplete.add(runner.record?.legionId > 0
          ? coordinator.getGroup(runner.record.battlefieldId, runner.record.legionId).key : '*');
      }
      trace?.record('allocation.discovery.completed', { battlefieldId: runner.record?.battlefieldId,
        legionId: runner.record?.legionId, roleCodeId: runner.record?.roleCodeId, action: 'failed', reason: error.message });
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

  for (const [group, members] of initial) {
    if (incomplete.has('*') || incomplete.has(group.key)) {
      for (const runner of members) runner.save({ state: 'idle_pending', error: '本批登记不完整，保留大本营状态等待再次分配' });
    } else prepared.push(...coordinator.allocateInitial(group, members));
  }
  for (const runner of restored) {
    const r = runner.record, group = coordinator.getGroup(r.battlefieldId, r.legionId);
    const counts = Object.fromEntries([...group.claims.keys()].map(id => [id, coordinator.assignedCount(group, id)]));
    trace?.record('allocation.assignment.restored', { battlefieldId: r.battlefieldId, legionId: r.legionId,
      roleCodeId: r.roleCodeId, ...r.initialTargetAssignment, counts, restored: true });
  }
  // All durable assignments across all groups now exist. Connected execution uses the ordinary slot queue.
  if (!signal.aborted) {
    const eligible = new Set();
    for (const runner of prepared) {
      const r = runner.record, group = coordinator.getGroup(r.battlefieldId, r.legionId);
      if ((incomplete.has('*') || incomplete.has(group.key)) && !firstMarchStarted(r)
        && !r.firstMarchCompletedBeforeV8) {
        runner.save({ state: 'idle_pending', error: '登记尚未齐备，保留原分配等待执行' });
        continue;
      }
      runner.batchDiscovered = true;
      eligible.add(runner);
    }
    // Keep transient scheduling hints local to this verified battlefield and legion.
    const membersByGroup = new Map();
    for (const runner of eligible) {
      const group = coordinator.getGroup(runner.record.battlefieldId, runner.record.legionId);
      if (!membersByGroup.has(group)) membersByGroup.set(group, []);
      runner.peers = membersByGroup.get(group);
      runner.peers.push({
        batch: runner.batch,
        get targetId() { return runner.record.target?.buildingId; },
        dueBy(deadline) {
          const r = runner.record;
          return r.marchAccepted && !saltTestPendingKind(r) && ['ready', 'waiting_arrival', 'marching'].includes(r.state)
            && computeMarchCheckDeadlineMs(r) <= deadline;
        },
      });
    }
    // Keep recovery first, then the already shuffled and persisted allocation order.
    const results = await Promise.allSettled([...eligible].map(runner => runner.run()));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
  return coordinator;
}
