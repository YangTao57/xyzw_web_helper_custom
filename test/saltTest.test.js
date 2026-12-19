import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCELERATED_MARCH_CHECK_MS,
  saltTestPhaseAt,
  ATTACK_INTERVAL_MS,
  MIN_MARCH_MS,
  MIN_RULE_ATTACK_INTERVAL_MS,
  SALT_TEST_STORAGE_KEY,
  arrived,
  computeAttackCooldownMs,
  createSaltTestRecordStore,
  detectRoleDeath,
  inspectBuildingOccupancy,
  mergeSaltTestBattlefield,
  publicBattlefieldView,
  neighbors,
  chooseBalanced,
  compareTargetPriority,
  firstMarchStarted,
  saltTestResult,
  saltTestRowLabel,
  saltTestNavigationPlan,
} from '../src/utils/saltTest/model.js';
import { SaltTestCoordinator } from '../src/utils/saltTest/coordinator.js';
import { SaltTestRunner, runSaltTestBatch } from '../src/utils/saltTest/runner.js';
import { SALT_TEST_DIAGNOSTIC_VERSION, SaltTestDiagnosticRecorder, expandSaltTestEvents, saltTestBattlefieldEvidence } from '../src/utils/saltTest/diagnostics.js';
import { computeMarchCheckDeadlineMs, evaluateAcceleration, inspectOwnMarch, resolveMaxAccelerationAttempts } from '../src/utils/saltTest/accelerator.js';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    raw: map,
  };
}

function createSimulation(options = {}) {
  let now = options.startTime ?? 100000;
  const controller = new AbortController();
  const storage = options.storage || memoryStorage();
  const records = createSaltTestRecordStore(storage, { disableIndexedDb: true });
  const diagStorage = { async append() {} };
  const diagnostic = new SaltTestDiagnosticRecorder({
    accounts: [{ accountRef: 1, accountName: 'sim' }],
    storage: diagStorage,
    now: () => new Date(now).toISOString(),
  });

  const buildings = options.buildings || {
    '1_2': { id: '1_2', type: 1, hP: 3, maxHP: 3, belongsLegionId: -1 },
    '2_1': { id: '2_1', type: 1, hP: 3, maxHP: 3, belongsLegionId: -1 },
    '1_1': { id: '1_1', type: 1, hP: 3, maxHP: 3, belongsLegionId: -1 },
  };
  const roles = options.roles || {};
  const marches = {};
  const calls = [];
  let marchSeq = 10;
  let readOrder = 0;

  const sleep = async (ms, signal) => {
    if (signal?.aborted) throw Object.assign(new Error('任务已停止'), { stopped: true });
    now += Math.max(0, ms);
    // 推进所有已到时间的行军
    for (const [mId, m] of Object.entries(marches)) {
      if (!options.neverArrive && now >= m.endTime && roles[m.roleCodeId]?.state === 'march') {
        roles[m.roleCodeId].state = 'idle';
        roles[m.roleCodeId].position = { ...m.target };
        delete marches[mId];
      }
    }
  };

  function makeRunner(id, roleCfg = {}, runnerOpts = {}) {
    const legionID = roleCfg.legionID ?? 101;
    roles[id] ||= {
      state: roleCfg.state ?? 'watching',
      position: roleCfg.position ?? { x: 2, y: 2 },
      legionID,
      aB: roleCfg.aB ?? 0,
      d: roleCfg.d ?? 0,
      revive: 0,
    };

    const connect = async () => {
      const snapshot = {
        id: 'bf-sim-1',
        confId: 1,
        rolesSnapshotComplete: true,
        state: options.battlefieldState ?? 'started',
        roles,
        buildingData: buildings,
        marches,
        legions: { [legionID]: { id: legionID, strongholdId: options.strongholdId || '2_2' } },
      };

      const observe = () => ({ order: ++readOrder, revision: readOrder, observedAt: now,
        battlefieldId: snapshot.id, sourceRoleCodeId: id, snapshot: publicBattlefieldView(snapshot) });
      let observation = observe();
      const refresh = async () => {
        for (const [mId, m] of Object.entries(marches)) {
          if (!options.neverArrive && now >= m.endTime && roles[m.roleCodeId]?.state === 'march') {
            roles[m.roleCodeId].state = 'idle';
            roles[m.roleCodeId].position = { ...m.target };
            delete marches[mId];
          }
        }
        observation = observe();
        return roles[id];
      };

      return {
        battlefieldId: 'bf-sim-1',
        roleCodeId: id,
        get fullObservation() { return observation; },
        get lastSeq() { return calls.length; },
        get role() { return roles[id]; },
        get snapshot() { return snapshot; },
        refresh,
        close() {},
        async send(cmd, params = {}) {
          calls.push({ id, cmd, params, at: now });
          if (options.onSend) {
            const custom = await options.onSend({ id, cmd, params, now, roles, buildings, marches });
            if (custom !== undefined) return custom;
          }
          if (cmd === 'war_setbattleteam') {
            roles[id].state = 'idle';
            return {};
          }
          if (cmd === 'war_startmarch') {
            const mId = ++marchSeq;
            const durationMs = options.marchDurationMs ?? 100000;
            marches[String(mId)] = {
              marchId: mId,
              roleCodeId: id,
              target: params.target,
              endTime: now + durationMs,
            };
            roles[id].state = 'march';
            return { marchId: mId };
          }
          if (cmd === 'war_speedup') {
            if (options.speedupTimeout) throw new Error('盐场测试请求超时：war_speedup');
            const m = marches[String(params.marchId)];
            if (m) {
              const left = Math.max(0, m.endTime - now);
              m.endTime = now + Math.floor(left / 2);
            }
            return { ok: true };
          }
          if (cmd === 'war_startattackbuilding') {
            if (options.attackTimeoutOnce && calls.filter(c => c.id === id && c.cmd === 'war_startattackbuilding').length === 1) {
              throw new Error('盐场测试请求超时：war_startattackbuilding');
            }
            if (options.killRoleOnAttack === id) {
              roles[id].d += 1;
              roles[id].state = 'over';
              return {};
            }
            const b = buildings[params.buildingId];
            assert.ok(b && b.hP > 0, `不应在 HP=${b?.hP} 时继续攻击`);
            b.hP = Math.max(0, b.hP - 1);
            roles[id].aB += 1;
            if (b.hP === 0 && !options.stallOwnerUpdate) {
              b.belongsLegionId = roles[id].legionID;
              b.seizeTime = Math.floor(now / 1000);
              b.protectTime = Math.floor(now / 1000) + 180;
            }
            return { ok: true };
          }
          return {};
        },
      };
    };

    return new SaltTestRunner({
      tokenId: id,
      records,
      connect,
      signal: controller.signal,
      now: () => now,
      sleep,
      diagnostic: diagnostic.scope({ accountName: id }),
      maxTargets: 1,
      occupancyOptions: { allowSingleRoleSnapshot: true, ...options.occupancyOptions },
      ...runnerOpts,
    });
  }

  return {
    makeRunner,
    controller,
    storage,
    records,
    diagnostic,
    buildings,
    roles,
    marches,
    calls,
    get now() { return now; },
    set now(v) { now = v; },
  };
}

test('单账号连续攻击扣除1HP、遵守默认6秒(最低>=5秒)冷却，HP归零后停止攻击并确认占领', async () => {
  const sim = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 3, maxHP: 3, belongsLegionId: -1 } },
  });
  const runner = sim.makeRunner('A', { legionID: 7 });
  await runSaltTestBatch([runner], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
    diagnostic: sim.diagnostic,
  });

  const attacks = sim.calls.filter(c => c.cmd === 'war_startattackbuilding');
  assert.equal(attacks.length, 3);
  for (let i = 1; i < attacks.length; i++) {
    const gap = attacks[i].at - attacks[i - 1].at;
    assert.ok(gap >= MIN_RULE_ATTACK_INTERVAL_MS, `攻击间隔 ${gap}ms 低于5秒硬约束`);
    assert.ok(gap >= ATTACK_INTERVAL_MS, `默认调度间隔 ${gap}ms 应 >= 6秒`);
  }
  assert.equal(sim.buildings['1_2'].hP, 0);
  assert.equal(sim.buildings['1_2'].belongsLegionId, 7);
  assert.equal(runner.record.state, 'occupied');
  assert.equal(runner.record.occupiedTargets.length, 1);

  // 占领成功后再次运行不会重复攻击已占领据点
  const beforeCount = attacks.length;
  await runSaltTestBatch([sim.makeRunner('A', { legionID: 7 })], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startattackbuilding').length, beforeCount);
});

test('页面刷新后攻击冷却仍通过持久化记录生效，不能绕过冷却', () => {
  const storage = memoryStorage();
  const store = createSaltTestRecordStore(storage, { disableIndexedDb: true });
  store.save({
    tokenId: 'A',
    battlefieldId: 'bf1',
    roleCodeId: 'A',
    state: 'ready',
    lastAttackRequestAt: 10000,
    lastAttackAcceptedAt: 10200,
    nextAllowedAttackAt: 16200,
    attackHistory: [],
  });
  // 模拟页面刷新：重新创建 recordStore 实例读取 localStorage
  const reloaded = createSaltTestRecordStore(storage, { disableIndexedDb: true }).get('bf1', 'A');
  const waitAt12s = computeAttackCooldownMs(reloaded, 12000, ATTACK_INTERVAL_MS);
  assert.equal(waitAt12s, 4200);
  assert.ok(12000 + waitAt12s >= 10200 + MIN_RULE_ATTACK_INTERVAL_MS);
});

test('HP归零但归属尚未更新时进入 occupation_pending，绝不继续发送攻击', async () => {
  const sim = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 1, maxHP: 1, belongsLegionId: -1 } },
    stallOwnerUpdate: true,
  });
  const runner = sim.makeRunner('A', { legionID: 7 }, { captureConfirmTimeoutMs: 4000 });
  await runSaltTestBatch([runner], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });

  assert.equal(sim.calls.filter(c => c.cmd === 'war_startattackbuilding').length, 1);
  assert.equal(sim.buildings['1_2'].hP, 0);
  assert.equal(runner.record.state, 'occupation_pending');
});

test('攻击超时后保留 pendingAttack 进入 attack_unknown，不盲目重发', async () => {
  const sim = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 3, maxHP: 3, belongsLegionId: -1 } },
    attackTimeoutOnce: true,
  });
  const runner = sim.makeRunner('A', { legionID: 7 });
  await runSaltTestBatch([runner], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startattackbuilding').length, 1);
  assert.equal(runner.record.state, 'attack_unknown');
  assert.ok(runner.record.pendingAttack);

  // 刷新后回查：若服务器数据无变化仍不重发
  const resumed = sim.makeRunner('A', { legionID: 7 });
  await runSaltTestBatch([resumed], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startattackbuilding').length, 1);
  assert.equal(resumed.record.state, 'attack_unknown');
});

test('中立据点存在其他俱乐部玩家或无法识别军团时禁止攻击（失败关闭）', () => {
  const snapWithEnemyRole = {
    buildingData: { '1_2': { id: '1_2', type: 1, hP: 10, maxHP: 10, belongsLegionId: -1 } },
    roles: {
      self: { state: 'idle', position: { x: 1, y: 2 }, legionID: 7 },
      enemy: { state: 'idle', position: { x: 1, y: 2 }, legionID: 99 },
    },
  };
  const r1 = inspectBuildingOccupancy('1_2', 7, snapWithEnemyRole);
  assert.equal(r1.blocked, true);
  assert.equal(r1.reason, 'other-legion-occupant-detected');
  assert.deepEqual(r1.otherLegions, [99]);

  const snapWithUnknownMemberField = {
    buildingData: {
      '1_2': { id: '1_2', type: 1, hP: 10, maxHP: 10, belongsLegionId: -1, memberV2: [{ unknownKey: 1 }] },
    },
    roles: {
      self: { state: 'idle', position: { x: 1, y: 2 }, legionID: 7 },
      ally: { state: 'idle', position: { x: 2, y: 2 }, legionID: 7 },
    },
  };
  const r2 = inspectBuildingOccupancy('1_2', 7, snapWithUnknownMemberField);
  assert.equal(r2.blocked, true);
  assert.equal(r2.reason, 'building-occupant-legion-unverifiable');

  const snapSingleRole = {
    buildingData: { '1_2': { id: '1_2', type: 1, hP: 10, maxHP: 10, belongsLegionId: -1 } },
    roles: { self: { state: 'idle', position: { x: 1, y: 2 }, legionID: 7 } },
  };
  const r3 = inspectBuildingOccupancy('1_2', 7, snapSingleRole);
  assert.equal(r3.blocked, true);
  assert.equal(r3.reason, 'occupancy-unverifiable-single-role-snapshot');
});

test('行军加速规则：剩余<=10秒不加速、前段一跳可加速两次、超时不重复消耗、复查仍须核验真实到达', async () => {
  const marchInfoLow = inspectOwnMarch({
    marches: { '25': { marchId: 25, roleCodeId: 'A', endTime: 109000 } },
  }, 'A', null, 100000);
  const dLow = evaluateAcceleration({ record: {}, marchInfo: marchInfoLow });
  assert.equal(dLow.shouldAccelerate, false);
  assert.equal(dLow.reason, 'remaining-time-below-10s');

  // 前段正常加速两次，到期后仍通过真实坐标核验到达
  const simOk = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 1, maxHP: 1, belongsLegionId: -1 } },
    marchDurationMs: 100000,
  });
  const rOk = simOk.makeRunner('A', { legionID: 7 });
  await runSaltTestBatch([rOk], simOk.controller.signal, { occupancyOptions: { allowSingleRoleSnapshot: true } });
  assert.equal(simOk.calls.filter(c => c.cmd === 'war_speedup').length, 2);
  assert.equal(rOk.record.state, 'occupied');

  // 加速请求超时后绝不重复发送 war_speedup，回退至 120s 到达检查
  const simTimeout = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 1, maxHP: 1, belongsLegionId: -1 } },
    speedupTimeout: true,
  });
  const rTimeout = simTimeout.makeRunner('A', { legionID: 7 });
  await runSaltTestBatch([rTimeout], simTimeout.controller.signal, { occupancyOptions: { allowSingleRoleSnapshot: true } });
  assert.equal(simTimeout.calls.filter(c => c.cmd === 'war_speedup').length, 1);
  assert.equal(rTimeout.record.state, 'occupied');

  // 复查时若角色仍未真实到达，不能发送攻击
  const simNever = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 1, maxHP: 1, belongsLegionId: -1 } },
    neverArrive: true,
  });
  const rNever = simNever.makeRunner('A', { legionID: 7 }, { arrivalPollTimeoutMs: 3000 });
  await runSaltTestBatch([rNever], simNever.controller.signal, { occupancyOptions: { allowSingleRoleSnapshot: true } });
  assert.equal(simNever.calls.filter(c => c.cmd === 'war_startattackbuilding').length, 0);
  assert.equal(rNever.record.state, 'failed');
});

test('多军团独立分组、同军团协作攻击同一目标、跨军团冲突避让且单军团失败不影响他团', async () => {
  const sim = createSimulation({
    buildings: {
      '1_2': { id: '1_2', type: 3, hP: 4, maxHP: 4, belongsLegionId: -1 },
      '2_1': { id: '2_1', type: 1, hP: 2, maxHP: 2, belongsLegionId: -1 },
      '1_1': { id: '1_1', type: 1, hP: 2, maxHP: 2, belongsLegionId: -1 },
    },
    onSend: ({ id, cmd }) => {
      if (id === 'C1' && cmd === 'war_startmarch') {
        throw Object.assign(new Error('军团C行军失败'), { serverRejected: true, code: 200020 });
      }
      return undefined;
    },
  });

  const a1 = sim.makeRunner('A1', { legionID: 10 });
  const a2 = sim.makeRunner('A2', { legionID: 10 });
  const b1 = sim.makeRunner('B1', { legionID: 20 });
  const c1 = sim.makeRunner('C1', { legionID: 30 });

  const coordinator = await runSaltTestBatch([a1, a2, b1, c1], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
    diagnostic: sim.diagnostic,
  });

  // 军团10的两个账号协作攻击同一个目标
  const a1Targets = sim.calls.filter(c => c.id === 'A1' && c.cmd === 'war_startattackbuilding').map(c => c.params.buildingId);
  const a2Targets = sim.calls.filter(c => c.id === 'A2' && c.cmd === 'war_startattackbuilding').map(c => c.params.buildingId);
  assert.ok(a1Targets.length > 0 && a2Targets.length > 0);
  assert.equal(a1Targets[0], a2Targets[0], '同军团应集中攻击同一目标');

  // 军团20避开了军团10的目标（跨军团目标冲突检测生效）
  const b1Targets = sim.calls.filter(c => c.id === 'B1' && c.cmd === 'war_startattackbuilding').map(c => c.params.buildingId);
  assert.ok(b1Targets.length > 0);
  assert.notEqual(b1Targets[0], a1Targets[0], '不同军团应避让同一中立据点冲突');

  // 军团30失败不影响军团10与军团20成功占领
  assert.equal(c1.record.state, 'failed');
  const summary = coordinator.summarize()['bf-sim-1'];
  assert.equal(summary['10'].occupiedTargets.length, 1);
  assert.equal(summary['20'].occupiedTargets.length, 1);
});

test('角色死亡判定与死亡后立即停止该账号，不影响同军团其他账号且不自动复活', async () => {
  // 区分战场结束的 over 与真实死亡
  assert.equal(detectRoleDeath({ state: 'over', d: 0 }, { d: 0 }, { state: 'ended' }).isDead, false);
  assert.equal(detectRoleDeath({ state: 'over', d: 0 }, { d: 0 }, { state: 'started' }).isDead, false);
  assert.equal(detectRoleDeath({ state: 'over', d: 1 }, { d: 0 }, { state: 'started' }).isDead, true);

  const sim = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 3, maxHP: 3, belongsLegionId: -1 } },
    killRoleOnAttack: 'A1',
  });
  const a1 = sim.makeRunner('A1', { legionID: 10 });
  const a2 = sim.makeRunner('A2', { legionID: 10 });

  await runSaltTestBatch([a1, a2], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
    diagnostic: sim.diagnostic,
  });

  // A1 死亡后立即停止，只攻击了 1 次，且没有重新布阵、重新行军或复活
  assert.equal(a1.record.state, 'dead');
  assert.equal(sim.calls.filter(c => c.id === 'A1' && c.cmd === 'war_startattackbuilding').length, 1);
  assert.equal(sim.calls.filter(c => c.id === 'A1' && /revive|relive/.test(c.cmd)).length, 0);

  // 同军团 A2 不受影响，继续打完并成功占领
  assert.equal(a2.record.state, 'occupied');
  assert.equal(sim.buildings['1_2'].belongsLegionId, 10);

  // 诊断事件包含 role.dead.detected 与 role.operation.stopped，且不泄露敏感字段
  const snap = await sim.diagnostic.snapshot();
  assert.ok(snap.events.some(e => e.event === 'role.dead.detected'));
  assert.ok(snap.events.some(e => e.event === 'role.operation.stopped'));
  assert.ok(snap.events.some(e => e.event === 'occupation.capture.confirmed'));
  assert.equal(sim.storage.raw.has(SALT_TEST_STORAGE_KEY), true);
  assert.equal(sim.storage.raw.has('xyzw_salt_once_v1'), false);
});

test('连续2轮攻击后HP无下降时立即停攻保护，不空打至轮次上限', async () => {
  const sim = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 5, maxHP: 5, belongsLegionId: -1 } },
    onSend: ({ id, cmd, roles }) => {
      if (cmd === 'war_startattackbuilding') {
        // 模拟据点处于保护期或免疫：服务器接受且本号 aB 计数增长，但目标 HP 未降
        roles[id].aB += 1;
        return { ok: true };
      }
      return undefined;
    },
  });
  const runner = sim.makeRunner('A', { legionID: 7 });
  await runSaltTestBatch([runner], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
    diagnostic: sim.diagnostic,
  });
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startattackbuilding').length, 2);
  assert.equal(runner.record.state, 'blocked');
  assert.match(runner.record.error, /HP 未下降/);
});

test('war_speedup返回成功但剩余时间未缩短时保守回退120秒检查且不重发加速', async () => {
  const sim = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 1, maxHP: 1, belongsLegionId: -1 } },
    onSend: ({ cmd }) => {
      if (cmd === 'war_speedup') return { ok: true }; // 不缩短 marches 中的 endTime
      return undefined;
    },
  });
  const runner = sim.makeRunner('A', { legionID: 7 });
  await runSaltTestBatch([runner], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });
  assert.equal(sim.calls.filter(c => c.cmd === 'war_speedup').length, 1);
  assert.equal(runner.record.accelerationSucceeded, false);
  assert.equal(runner.record.marchWaitMs, MIN_MARCH_MS);
  assert.equal(runner.record.state, 'occupied');
});

test('同军团残血保护：HP=1时多账号协同只发出1次有效攻击，无并发溢出', async () => {
  const sim = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 1, maxHP: 1, belongsLegionId: -1 } },
  });
  const a1 = sim.makeRunner('A1', { legionID: 10 });
  const a2 = sim.makeRunner('A2', { legionID: 10 });
  const a3 = sim.makeRunner('A3', { legionID: 10 });
  await runSaltTestBatch([a1, a2, a3], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startattackbuilding').length, 1);
  assert.equal(sim.buildings['1_2'].belongsLegionId, 10);
});

test('冷却期间释放连接槽位避免maxActive饿死，且到达后中立据点被他团驻守时自动换点', async () => {
  let closeCount = 0;
  const sim = createSimulation({
    buildings: {
      '1_2': { id: '1_2', type: 1, hP: 2, maxHP: 2, belongsLegionId: -1 },
      '1_1': { id: '1_1', type: 1, hP: 2, maxHP: 2, belongsLegionId: -1 },
    },
  });
  const origMake = sim.makeRunner;
  const runner = origMake('A', { legionID: 7 });
  const origConnect = runner.connect;
  runner.connect = async (...args) => {
    const sess = await origConnect(...args);
    const origClose = sess.close;
    sess.close = () => { closeCount++; origClose(); };
    // 当 A 到达 1_2 后，模拟他团玩家出现在 1_2 触发拦截与自动换点至 2_1
    const origRefresh = sess.refresh;
    sess.refresh = async () => {
      const role = await origRefresh();
      if (role.state === 'idle' && role.position.x === 1 && role.position.y === 2) {
        sim.roles.enemy = { state: 'idle', position: { x: 1, y: 2 }, legionID: 88 };
      }
      return role;
    };
    return sess;
  };

  await runSaltTestBatch([runner], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });
  assert.ok(closeCount >= 2, `期望在等待与冷却期间释放连接，实际 closeCount=${closeCount}`);
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startattackbuilding' && c.params.buildingId === '1_2').length, 0);
  assert.equal(sim.buildings['1_1'].belongsLegionId, 7);
  assert.equal(runner.record.state, 'occupied');
});

test('V3：高分据点优先（核心120>100>80>50>30）、开局30分跳板前瞻、己方大本营通行且最多跨2跳', async () => {
  const { roadPointList } = await import('../src/utils/legionWar.js');
  const buildFullMap = (ownedIds = [], legionId = 100) => {
    const b = {};
    for (const t of roadPointList) {
      if (t.type === 9) continue;
      b[t.id] = {
        id: t.id,
        type: t.type,
        belongsLegionId: ownedIds.includes(t.id) ? legionId : (t.type === 4 ? 999 : -1),
        hP: t.type === 6 ? 120 : 10,
        maxHP: t.type === 6 ? 120 : 10,
      };
    }
    return b;
  };
  const meta = { legionWarMap: 13, mapName: 'legionWarMap' };

  // 1. 从 26_22 开局，3个等距30分据点中通过前瞻自动选中 26_25（同时通往 80分 29_26 和 50分 24_27）
  const p1 = saltTestNavigationPlan(
    { position: { x: 26, y: 22 }, legionID: 100, state: 'idle' },
    buildFullMap(['26_22']),
    [],
    meta,
  );
  assert.equal(p1.candidates[0].buildingId, '26_25');
  assert.equal(p1.candidates[0].buildingHops, 1);

  // 2. 占领 26_25 后站在 26_22，可跨 26_25 直达 80分 29_26（2跳），优先级高于 50分 24_27 与 30分 26_20
  const p2 = saltTestNavigationPlan(
    { position: { x: 26, y: 22 }, legionID: 100, state: 'idle' },
    buildFullMap(['26_22', '26_25']),
    [],
    meta,
  );
  assert.equal(p2.candidates[0].buildingId, '29_26');
  assert.equal(p2.candidates[0].score, 80);
  assert.equal(p2.candidates[0].buildingHops, 2);
  assert.ok(p2.candidates.every(c => c.buildingHops <= 2), '不应包含超过2跳的候选');

  // 3. 站在 26_20 时允许跨越己方大本营 26_22 前往 26_25 / 28_24（2跳）
  const p3 = saltTestNavigationPlan(
    { position: { x: 26, y: 20 }, legionID: 100, state: 'idle' },
    buildFullMap(['26_22', '26_20']),
    [],
    meta,
  );
  assert.ok(p3.candidates.some(c => c.buildingId === '26_25' && c.buildingHops === 2));
  assert.ok(p3.candidates.some(c => c.buildingId === '28_24' && c.buildingHops === 2));

  // 4. 站在内圈 50分 23_19 时，核心 20_17（120分）排在第一优先级
  const p4 = saltTestNavigationPlan(
    { position: { x: 23, y: 19 }, legionID: 100, state: 'idle' },
    buildFullMap(['26_22', '23_19']),
    [],
    meta,
  );
  assert.equal(p4.candidates[0].buildingId, '20_17');
  assert.equal(p4.candidates[0].type, 6);
  assert.equal(p4.candidates[0].score, 120);
});

test('V3：attack_unknown 触发军团目标级冻结，同军团其他账号不会继续攻击同一目标', async () => {
  const sim = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 3, maxHP: 3, belongsLegionId: -1 } },
    attackTimeoutOnce: true,
  });
  const a1 = sim.makeRunner('A1', { legionID: 10 });
  const a2 = sim.makeRunner('A2', { legionID: 10 });
  await runSaltTestBatch([a1, a2], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });
  // A1 超时冻结后，A2 不得继续攻击 1_2
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startattackbuilding').length, 1);
  const sender = [a1, a2].find(r => r.tokenId === attacks(sim)[0].id);
  const peer = sender === a1 ? a2 : a1;
  assert.equal(sender.record.state, 'attack_unknown');
  assert.ok(sender.record.pendingAttack);
  assert.equal(peer.record.state, 'teammate_frozen');
  assert.equal(peer.record.pendingAttack, null);
});

test('V3：加速核验扣除自然时间流逝且不可读时保守回退；跨2跳行军连续加速2次间隔3秒', async () => {
  // 1. 自然时间流逝 1 秒但未实际加速，应判定失败并回退保守等待
  const simDrift = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 1, maxHP: 1, belongsLegionId: -1 } },
    onSend: ({ cmd }) => {
      if (cmd === 'war_speedup') {
        simDrift.now += 1000; // 仅自然流逝 1s，endTime 未变
        return { ok: true };
      }
      return undefined;
    },
  });
  const rDrift = simDrift.makeRunner('A', { legionID: 7 });
  await runSaltTestBatch([rDrift], simDrift.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });
  assert.equal(rDrift.record.accelerationSucceeded, false);
  assert.equal(rDrift.record.accelerationEffectConfirmed, false);
  assert.equal(rDrift.record.marchWaitMs, MIN_MARCH_MS);

  // 2. 跨 2 跳行军（26_22 -> 26_25(己方) -> 29_26(80分)）：连续加速 2 次且间隔 >= 3000ms
  const { roadPointList } = await import('../src/utils/legionWar.js');
  const mapBuildings = {};
  for (const t of roadPointList) {
    if (t.type === 9) continue;
    mapBuildings[t.id] = {
      id: t.id,
      type: t.type,
      belongsLegionId: ['26_22', '26_25'].includes(t.id) ? 100 : (t.type === 4 ? 999 : -1),
      hP: 1,
      maxHP: 1,
    };
  }
  const sim2Hop = createSimulation({
    strongholdId: '26_22',
    buildings: mapBuildings,
    marchDurationMs: 240000,
  });
  const r2Hop = sim2Hop.makeRunner('B', { legionID: 100, position: { x: 26, y: 22 } });
  const origConnect = r2Hop.connect;
  r2Hop.connect = async (...args) => {
    const sess = await origConnect(...args);
    sess.snapshot.legionWarMap = 13;
    sess.snapshot.mapName = 'legionWarMap';
    return sess;
  };
  await runSaltTestBatch([r2Hop], sim2Hop.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });
  const speedups = sim2Hop.calls.filter(c => c.cmd === 'war_speedup');
  assert.equal(speedups.length, 2, '跨2跳行军应连续加速2次');
  assert.ok(speedups[1].at - speedups[0].at >= 3000, `两次加速间隔应 >= 3000ms，实际 ${speedups[1].at - speedups[0].at}ms`);
  assert.equal(r2Hop.record.state, 'occupied');
  assert.equal(sim2Hop.buildings['29_26'].belongsLegionId, 100);
});

test('V3：页面刷新后新协调器自动回填跨军团目标认领与待核验状态，且诊断版本为 V8', async () => {
  assert.equal(SALT_TEST_DIAGNOSTIC_VERSION, 'SALT_TEST_V8_20261207');
  const storage = memoryStorage();
  const store = createSaltTestRecordStore(storage, { disableIndexedDb: true });
  store.save({
    tokenId: 'A1',
    battlefieldId: 'bf-sim-1',
    roleCodeId: 'A1',
    legionId: 10,
    state: 'waiting_arrival',
    target: { buildingId: '1_2', x: 1, y: 2, type: 1, buildingHops: 1 },
    marchIntentAt: 100000,
    marchStartedAt: 100000,
    marchAccepted: true,
    attackHistory: [],
  });
  const coord = new SaltTestCoordinator();
  coord.registerRole({ battlefieldId: 'bf-sim-1', legionId: 10, roleCodeId: 'A1', tokenId: 'A1' });
  coord.restoreRoleRecord({
    battlefieldId: 'bf-sim-1',
    legionId: 10,
    roleCodeId: 'A1',
    record: store.get('bf-sim-1', 'A1'),
  });
  assert.deepEqual(coord.getConflictingLegions('bf-sim-1', 20, '1_2'), [10]);
  assert.equal(coord.summarize()['bf-sim-1']['10'].currentTarget, '1_2');
});

test('V4：P0-2 blocked 态持久化冻结与 blockedTargets 在刷新后完整恢复，队友不得续攻', () => {
  const storage = memoryStorage();
  const store = createSaltTestRecordStore(storage, { disableIndexedDb: true });
  store.save({
    tokenId: 'A1',
    battlefieldId: 'bf-sim-1',
    roleCodeId: 'A1',
    legionId: 10,
    state: 'blocked',
    target: { buildingId: '1_2', x: 1, y: 2, type: 1, buildingHops: 1 },
    frozenTarget: { buildingId: '1_2', reason: 'consecutive-zero-hp-delta', mode: 'freeze-all', at: 100000 },
    blockedTargets: ['1_2'],
    attackHistory: [],
  });
  const coord = new SaltTestCoordinator();
  coord.registerRole({ battlefieldId: 'bf-sim-1', legionId: 10, roleCodeId: 'A1', tokenId: 'A1' });
  coord.registerRole({ battlefieldId: 'bf-sim-1', legionId: 10, roleCodeId: 'A2', tokenId: 'A2' });
  coord.restoreRoleRecord({
    battlefieldId: 'bf-sim-1',
    legionId: 10,
    roleCodeId: 'A1',
    record: store.get('bf-sim-1', 'A1'),
  });
  const permit = coord.tryAcquireAttackPermit('bf-sim-1', 10, '1_2', 'A2', 5);
  assert.equal(permit.granted, false);
  assert.equal(permit.reason, 'target-verification-pending');
  assert.equal(coord.isTargetStoppedForGroup('bf-sim-1', 10, '1_2'), 'verification_pending');
  assert.equal(coord.getGroup('bf-sim-1', 10).blockedTargets.has('1_2'), true);
});

test('V4：P0-3 延迟结算（轮询无任何变化）保留 pendingAttack 并全军团冻结，原账号与队友均不发第2击', async () => {
  const sim = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 1, maxHP: 5, belongsLegionId: -1 } },
    onSend: ({ cmd }) => {
      if (cmd === 'war_startattackbuilding') {
        // 模拟服务端延迟结算：接受请求但 3 次轮询内 HP 与 aB 均无变化
        return { ok: true };
      }
      return undefined;
    },
  });
  const a1 = sim.makeRunner('A1', { legionID: 10 });
  const a2 = sim.makeRunner('A2', { legionID: 10 });
  await runSaltTestBatch([a1, a2], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startattackbuilding').length, 1);
  const sender = [a1, a2].find(r => r.tokenId === attacks(sim)[0].id);
  assert.equal(sender.record.state, 'attack_unknown');
  const waiter = sender === a1 ? a2 : a1;
  assert.ok(sender.record.pendingAttack, '实际发送者必须保留 pendingAttack');
  assert.equal(sender.record.frozenTarget?.buildingId, '1_2');
  assert.equal(waiter.record.pendingAttack, null);
  assert.equal(waiter.record.state, 'teammate_frozen');
});

test('V4：P1-4 reconcilePendingAttack 仅目标 HP 下降而本号 aB 未变时保持待核验，不误判已结算', async () => {
  const sim = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 5, maxHP: 5, belongsLegionId: -1 } },
    attackTimeoutOnce: true,
  });
  const a1 = sim.makeRunner('A1', { legionID: 10 });
  await runSaltTestBatch([a1], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });
  assert.equal(a1.record.state, 'attack_unknown');

  // 模拟其他玩家攻击导致目标 HP 下降，但 A1 的 aB 未变
  sim.buildings['1_2'].hP = 4;
  const resumed = sim.makeRunner('A1', { legionID: 10 });
  await runSaltTestBatch([resumed], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startattackbuilding').length, 1);
  assert.equal(resumed.record.state, 'attack_unknown');
  assert.match(resumed.record.error, /个人计数未变化/);
});

test('V4：P1-7 第一阶段行军明确被拒时在当批自动排除并改打下一候选据点；P2-2 归属为0触发中立驻守核验', async () => {
  const sim = createSimulation({
    buildings: {
      '1_2': { id: '1_2', type: 1, hP: 1, maxHP: 1, belongsLegionId: -1 },
      '1_1': { id: '1_1', type: 1, hP: 1, maxHP: 1, belongsLegionId: -1 },
    },
    onSend: ({ cmd, params }) => {
      if (cmd === 'war_startmarch' && params.target?.x === 1 && params.target?.y === 1) {
        throw Object.assign(new Error('目标暂时不可行军'), { serverRejected: true, code: 200020 });
      }
      return undefined;
    },
  });
  const runner = sim.makeRunner('A', { legionID: 7 });
  await runSaltTestBatch([runner], sim.controller.signal, {
    occupancyOptions: { allowSingleRoleSnapshot: true },
  });
  assert.equal(runner.record.state, 'occupied');
  assert.equal(sim.buildings['1_2'].belongsLegionId, 7);

  // P2-2: belongsLegionId === 0 在单角色快照下也应触发失败关闭，不得绕过驻守检查
  const occZero = inspectBuildingOccupancy('1_2', 7, {
    buildingData: { '1_2': { id: '1_2', type: 1, hP: 10, maxHP: 10, belongsLegionId: 0 } },
    roles: { self: { state: 'idle', position: { x: 1, y: 2 }, legionID: 7 } },
  });
  assert.equal(occZero.blocked, true);
  assert.equal(occZero.reason, 'occupancy-unverifiable-single-role-snapshot');
});

const testTarget = { buildingId: '1_2', x: 1, y: 2, type: 1, buildingHops: 1, belongsLegionId: -1 };
const atTarget = { state: 'idle', position: { x: 1, y: 2 }, legionID: 7 };
const tile = (hP = 5, belongsLegionId = -1, type = 1) => ({ type, hP, maxHP: hP, belongsLegionId, memberV2: {}, battleQueue: {} });
const attacks = sim => sim.calls.filter(call => call.cmd === 'war_startattackbuilding');
const runBatch = (sim, ...runners) => runSaltTestBatch(runners, sim.controller.signal);

function seedAtTarget(sim, id, changes = {}) {
  sim.records.save({
    tokenId: id, battlefieldId: 'bf-sim-1', roleCodeId: id, legionId: 7, state: 'ready', teamReady: true,
    marchIntentAt: sim.now, marchStartedAt: sim.now, marchAccepted: true, marchWaitMs: 0,
    target: testTarget, excluded: [], attackHistory: [], attempts: 1, deathBaseline: { d: 0 }, ...changes,
  });
}

test('时间戳驻守表按角色键核验本号、同团、他团和未识别成员，空值与空集合分别处理', () => {
  const roles = { A: { legionID: 7 }, B: { legionID: 7 }, C: { legionID: 8 } };
  const check = (memberV2, battleQueue = {}) => inspectBuildingOccupancy('1_2', 7, {
    buildingData: { '1_2': { ...tile(), memberV2, battleQueue } }, roles,
  });
  assert.equal(check({ A: 1795000000, B: 1795000010 }).blocked, false);
  assert.deepEqual(check({ A: 1795000000, C: 1795000010 }).otherLegions, [8]);
  assert.equal(check({ unknown: 1795000010 }).blocked, true);
  assert.equal(check({}, { A: 1795000010 }).blocked, true);
  assert.equal(check(null, null).blocked, true);
  assert.equal(check({}).blocked, false);
});

test('增量嵌套成员支持新增与撤离，全量刷新替换过期的角色、地块和行军', () => {
  const snapshot = {};
  mergeSaltTestBattlefield(snapshot, {
    roles: { A: { legionID: 7 }, B: { legionID: 8 } },
    buildingData: { '1_2': { ...tile(), memberV2: { A: 1, B: 2 } } }, marches: { 11: { codeId: 'A' } },
  }, { full: true });
  mergeSaltTestBattlefield(snapshot, { buildingData: { '1_2': { memberV2: { B: null, C: 3 } } } });
  assert.deepEqual(snapshot.buildingData['1_2'].memberV2, { A: 1, C: 3 });
  mergeSaltTestBattlefield(snapshot, { roles: { A: { legionID: 7 } }, buildingData: { '2_1': tile() } }, { full: true });
  assert.deepEqual(Object.keys(snapshot.roles), ['A']);
  assert.deepEqual(Object.keys(snapshot.buildingData), ['2_1']);
  assert.deepEqual(snapshot.marches, {});
});

test('主动查询约七秒才看到本人计数增长与空闲时，仍在正常结算窗口内', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile() } });
  const runner = sim.makeRunner('A', atTarget);
  const session = await runner.open();
  const started = sim.now;
  session.refresh = async () => {
    const elapsed = sim.now - started;
    return { state: elapsed >= 6900 ? 'idle' : 'battle', aB: elapsed >= 4900 ? 1 : 0, d: 0 };
  };
  const result = await runner.waitForAttackSettlement(session, '1_2', 5, { aB: 0, d: 0 });
  assert.equal(result.proof.hit, true);
  assert.ok(sim.now - started >= 6900);
});

test('正常发攻后只有公共 HP 下降时保留本人未决记录，跨批只选队友仍无法发出第二击', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile() }, onSend({ cmd, buildings }) {
    if (cmd === 'war_startattackbuilding') { buildings['1_2'].hP--; return {}; }
  } });
  const a = sim.makeRunner('A', { legionID: 7 });
  await runBatch(sim, a);
  assert.ok(a.record.pendingAttack);
  assert.equal(a.record.attackHistory.length, 0);
  const c = sim.makeRunner('C', { legionID: 7 });
  const coordinator = await runBatch(sim, c);
  assert.equal(coordinator.getTargetVerificationFreeze('bf-sim-1', 7, '1_2').roleCodeId, 'A');
  assert.deepEqual(attacks(sim).map(call => call.id), ['A']);
});

test('攻击已接受后读断线，释放门闩前冻结原角色，旁观者不会成为冻结持有人', async () => {
  let accepted = false;
  const sim = createSimulation({ buildings: { '1_2': tile() }, onSend({ id, cmd }) {
    if (id === 'A' && cmd === 'war_startattackbuilding') { accepted = true; return {}; }
  } });
  const coordinator = new SaltTestCoordinator();
  seedAtTarget(sim, 'A');
  seedAtTarget(sim, 'B');
  const a = sim.makeRunner('A', atTarget, { coordinator }), b = sim.makeRunner('B', atTarget, { coordinator });
  const sa = await a.open(), sb = await b.open();
  const read = sa.refresh;
  sa.refresh = () => { if (accepted) throw Error('断线'); return read(); };
  assert.equal((await a.occupyTarget({ current: sa })).status, 'attack_unknown');
  assert.equal((await b.occupyTarget({ current: sb })).status, 'teammate_frozen');
  assert.ok(!b.record.pendingAttack);
  const cold = new SaltTestCoordinator();
  cold.restoreBattlefield(sa.battlefieldId, sim.records);
  assert.equal(cold.getTargetVerificationFreeze(sa.battlefieldId, 7, '1_2').roleCodeId, 'A');
  cold.clearTargetVerificationPending(sa.battlefieldId, 7, '1_2', 'A');
  assert.equal(cold.getTargetVerificationFreeze(sa.battlefieldId, 7, '1_2'), null);
  assert.deepEqual(attacks(sim).map(call => call.id), ['A']);
});

test('原发起人未被选中时仍可用本人新计数核验死亡，当批队友可继续', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile(2) }, onSend({ id, cmd }) {
    if (id === 'A' && cmd === 'war_startattackbuilding') return {};
  } });
  await runBatch(sim, sim.makeRunner('A', { legionID: 7 }));
  Object.assign(sim.roles.A, { state: 'over', d: 1 });
  const b = sim.makeRunner('B', { legionID: 7 });
  const coordinator = await runBatch(sim, b);
  const original = sim.records.get('bf-sim-1', 'A');
  assert.equal(original.state, 'dead');
  assert.equal(original.pendingAttack, null);
  assert.equal(original.frozenTarget, null);
  assert.equal(coordinator.getTargetVerificationFreeze('bf-sim-1', 7, '1_2'), null);
  assert.equal(b.record.state, 'occupied');
});

test('占领待确认支持原账号恢复以及下批只选队友，两种情形各登记一次', async () => {
  for (const selected of ['A', 'C']) {
    const sim = createSimulation({ buildings: { '1_2': tile(1) }, stallOwnerUpdate: true });
    const a = sim.makeRunner('A', { legionID: 7 }, { captureConfirmTimeoutMs: 3000 });
    await runBatch(sim, a);
    assert.equal(a.record.state, 'occupation_pending');
    // Simulate the V4 record schema, which lacked an explicit capturePending field.
    const legacy = sim.records.get('bf-sim-1', 'A');
    delete legacy.capturePending;
    sim.records.save(legacy);
    sim.buildings['1_2'].belongsLegionId = 7;
    const group = await runBatch(sim, sim.makeRunner(selected, { legionID: 7 }));
    assert.equal(sim.records.get('bf-sim-1', 'A').state, 'occupied');
    assert.equal(sim.records.get('bf-sim-1', 'A').occupiedTargets.length, 1);
    assert.equal(group.summarize()['bf-sim-1'][7].batchOccupiedCount, 1);
    const again = await runBatch(sim, sim.makeRunner(selected, { legionID: 7 }));
    assert.equal(again.summarize()['bf-sim-1'][7].batchOccupiedCount, 0);
    assert.equal(attacks(sim).length, 1);
  }
});

test('零归属和原敌方归属均保留待确认，新第三方归属传回重选分支', async () => {
  for (const owner of [0, 8]) {
    const sim = createSimulation({ buildings: { '1_2': tile(1, owner) }, stallOwnerUpdate: true });
    const a = sim.makeRunner('A', { legionID: 7 }, { captureConfirmTimeoutMs: 3000 });
    await runBatch(sim, a);
    assert.equal(a.record.state, 'occupation_pending');
    sim.buildings['1_2'].belongsLegionId = 9;
    sim.buildings['1_1'] = tile(1);
    const b = sim.makeRunner('A', { legionID: 7 }, { captureConfirmTimeoutMs: 3000 });
    await runBatch(sim, b);
    assert.deepEqual(attacks(sim).map(call => call.params.buildingId), ['1_2', '1_1']);
    assert.equal(b.record.target.buildingId, '1_1');
  }
});

test('两跳加速未决后刷新只读核验，旧记录与新记录均不重复扣费', async () => {
  for (const legacy of [true, false]) {
    const sim = createSimulation({ buildings: { '1_2': tile() } });
    const r = sim.makeRunner('A', { legionID: 7, state: 'march' });
    const at = sim.now - 1;
    seedAtTarget(sim, 'A', { state: 'accelerating', target: { ...testTarget, buildingHops: 2 },
      marchId: 11, accelerationIntentAt: at, accelerationAttempts: 1, accelerationConfirmedCount: 0,
      pendingAcceleration: legacy ? null : { marchId: 11, remainingMs: 160001, at, attempt: 1 } });
    sim.marches[11] = { id: 11, codeId: 'A', target: atTarget.position, endTime: sim.now + 160000 };
    await r.prepareAndMarch(await r.open());
    assert.equal(sim.calls.filter(call => call.cmd === 'war_speedup').length, 0);
    assert.equal(r.record.accelerationAttempts, 1);
  }
});

test('刷新后有同一行军首次净缩时证据，第二次也须从确认时刻等待三秒', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile() } });
  const r = sim.makeRunner('A', { legionID: 7, state: 'march' });
  const start = sim.now;
  seedAtTarget(sim, 'A', { state: 'accelerating', target: { ...testTarget, buildingHops: 2 },
    marchId: 11, accelerationIntentAt: start - 1, accelerationAttempts: 1, accelerationConfirmedCount: 0,
    pendingAcceleration: { marchId: 11, remainingMs: 160000, at: start - 1, attempt: 1 } });
  sim.marches[11] = { id: 11, roleCodeId: 'A', target: atTarget.position, endTime: start + 80000 };
  await r.prepareAndMarch(await r.open());
  const charges = sim.calls.filter(call => call.cmd === 'war_speedup');
  assert.equal(charges.length, 1);
  assert.ok(charges[0].at >= start + 3000);
  assert.equal(r.record.accelerationConfirmedCount, 2);
});

test('选择同一目的地时每号重算跳数和加速预算，无法抵达的成员跳过', () => {
  const coordinator = new SaltTestCoordinator();
  const snapshot = { buildingData: { '10_10': tile(8, 7, 4), '10_11': tile(3, 7), '10_12': tile() }, roles: {} };
  const select = (id, x, y) => coordinator.selectTarget({ battlefieldId: 'bf', legionId: 7, roleCodeId: id,
    role: { state: 'idle', position: { x, y }, legionID: 7 }, snapshot }).target;
  const a = select('A', 10, 10), b = select('B', 10, 11);
  assert.equal(a.buildingHops, 2);
  assert.equal(b.buildingHops, 1);
  assert.equal(resolveMaxAccelerationAttempts({ target: b }), 1);
  assert.equal(select('C', 30, 30), null);
});

test('加速时长与本人行军 ID 和终点绑定，有冲突或多条未定队列时跳过', () => {
  const snapshot = { marches: { 11: { id: 11, codeId: 7, remainingMs: 120000, to: { x: 1, y: 2 } } } };
  const direct = inspectOwnMarch(snapshot, '7', { marchId: 22, remainingMs: 4000 }, 100000);
  assert.equal(direct.marchId, 22);
  assert.equal(direct.remainingMs, 4000);
  assert.equal(evaluateAcceleration({ record: { target: testTarget }, marchInfo: direct }).shouldAccelerate, false);
  assert.equal(inspectOwnMarch(snapshot, '7', null, 100000, { marchId: 11, target: { x: 2, y: 1 } }).found, false);
  snapshot.marches[12] = { ...snapshot.marches[11], id: 12 };
  assert.equal(inspectOwnMarch(snapshot, '7', null, 100000, { target: testTarget }).found, false);
});

test('冻结的据点不会进入候补路径，成员离开只释放自己的跨军团认领', () => {
  const c = new SaltTestCoordinator();
  const scope = { battlefieldId: 'bf', legionId: 7 };
  for (const [id, buildingId] of [['A', '1_2'], ['B', '2_1']]) {
    c.restoreRoleRecord({ ...scope, roleCodeId: id, record: { state: 'marching', target: { buildingId } } });
  }
  assert.deepEqual(c.getConflictingLegions('bf', 8, '1_2'), [7]);
  c.markTargetVerificationPending('bf', 7, '1_2', { roleCodeId: 'A' });
  c.releaseTarget('bf', 7, '1_2', 'B');
  assert.equal(c.tryAcquireAttackPermit('bf', 7, '1_2', 'B', 5).granted, false);
  const selected = c.selectTarget({ ...scope, roleCodeId: 'C', role: { ...atTarget, position: { x: 2, y: 2 } },
    snapshot: { buildingData: { '1_2': tile() }, roles: {} } });
  assert.equal(selected.target, null);
});

test('只读进场可限次重试，已明确拒绝的唯一目标可在下批重试', async () => {
  let rejecting = true;
  const sim = createSimulation({ buildings: { '1_2': tile(1) }, onSend({ cmd }) {
    if (cmd === 'war_startmarch' && rejecting) throw Object.assign(Error('临时拒绝'), { serverRejected: true });
  } });
  const a = sim.makeRunner('A', { legionID: 7 });
  const connect = a.connect;
  let tries = 0;
  a.connect = (...args) => { if (++tries === 1) throw Error('首次读超时'); return connect(...args); };
  await runBatch(sim, a);
  assert.equal(tries, 3); // failed entry, discovery, then execution
  assert.equal(a.record.state, 'failed');
  rejecting = false;
  const b = sim.makeRunner('A', { legionID: 7 });
  await runBatch(sim, b);
  assert.equal(b.record.state, 'occupied');
  assert.equal(sim.calls.filter(call => call.cmd === 'war_startmarch').length, 2);
});

test('战场结束时零写命令，军团累计占领与本批新增分开，轮数上限和无目标有终态', async () => {
  const ended = createSimulation({ buildings: { '1_2': tile(1) }, battlefieldState: 'ended' });
  const off = ended.makeRunner('A', { legionID: 7 });
  await runBatch(ended, off);
  assert.equal(off.record.state, 'ended');
  assert.equal(saltTestResult(off.record).status, 'skipped');
  assert.equal(ended.calls.length, 0);
  const sim = createSimulation({ buildings: { '1_2': tile(1) } });
  const rows = [];
  const make = () => sim.makeRunner('A', { legionID: 7 }, { maxTargets: 5, onUpdate: row => rows.push(row) });
  await runBatch(sim, make());
  assert.equal(rows.at(-1).state, 'occupied');
  assert.equal(rows.at(-1).batchOccupiedCount, 1);
  assert.equal(saltTestResult(rows.at(-1)).status, 'completed');
  await runBatch(sim, make());
  assert.equal(rows.at(-1).state, 'no_target');
  assert.equal(rows.at(-1).batchOccupiedCount, 0);
  assert.equal(rows.at(-1).occupiedTargets.length, 1);
  assert.equal(saltTestResult(rows.at(-1)).status, 'skipped');
  const limited = createSimulation({ buildings: { '1_2': tile(2) } });
  const r = limited.makeRunner('B', { legionID: 7 }, { maxRoundsPerTarget: 1 });
  await runBatch(limited, r);
  assert.equal(r.record.state, 'round_limit');
  assert.equal(saltTestResult(r.record).status, 'warning');
  assert.equal(saltTestResult({ ...r.record, batchOccupiedCount: 1 }).status, 'partial');
});

test('公共归属已变为己方时可关闭未决目标，个人未命中与军团占领分别入账', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile(1) }, onSend({ cmd, buildings }) {
    if (cmd === 'war_startattackbuilding') { buildings['1_2'].belongsLegionId = 7; return {}; }
  } });
  const a = sim.makeRunner('A', { legionID: 7 });
  const coordinator = await runBatch(sim, a);
  assert.equal(a.record.attackHistory[0].personalHit, false);
  assert.equal(a.reportRow().batchRequestCount, 1);
  assert.equal(a.reportRow().batchHitCount, 0);
  assert.equal(saltTestResult(a.reportRow()).status, 'warning');
  assert.equal(a.record.attackHistory[0].captured, true);
  assert.equal(coordinator.getGroup('bf-sim-1', 7).attackCount, 0);
  assert.equal(coordinator.getGroup('bf-sim-1', 7).newCaptureCount, 1);
  assert.equal(attacks(sim).length, 1);
});

test('结算落盘失败仍冻结原发起人，持久化恢复前队友不能补发', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile() } });
  const coordinator = new SaltTestCoordinator();
  const a = sim.makeRunner('A', atTarget, { coordinator }), b = sim.makeRunner('B', atTarget, { coordinator });
  seedAtTarget(sim, 'A');
  seedAtTarget(sim, 'B');
  const sa = await a.open(), sb = await b.open();
  const persist = sim.records.save;
  sim.records.save = record => {
    if (record.roleCodeId === 'A' && record.attackHistory?.length) throw Error('存储不可用');
    persist(record);
  };
  await assert.rejects(a.occupyTarget({ current: sa }), /存储不可用/);
  await b.occupyTarget({ current: sb });
  assert.deepEqual(attacks(sim).map(call => call.id), ['A']);
  assert.ok(sim.records.get('bf-sim-1', 'A').pendingAttack);
  assert.equal(coordinator.getTargetVerificationFreeze('bf-sim-1', 7, '1_2').roleCodeId, 'A');
});

test('恢复时先打开队友再打开原账号，两份报告仍只统计一次同点占领', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile(1) }, stallOwnerUpdate: true });
  await runBatch(sim, sim.makeRunner('A', { legionID: 7 }, { captureConfirmTimeoutMs: 3000 }));
  sim.buildings['1_2'].belongsLegionId = 7;
  const rows = {};
  const make = id => sim.makeRunner(id, { legionID: 7 }, { onUpdate: row => { rows[id] = row; } });
  const coordinator = await runBatch(sim, make('C'), make('A'));
  assert.equal(rows.A.batchOccupiedCount, 1);
  assert.equal(rows.C.batchOccupiedCount, 0);
  assert.equal(coordinator.summarize()['bf-sim-1'][7].batchOccupiedCount, 1);
  assert.equal(attacks(sim).length, 1);
});

test('待核验状态携带自建定时汇总约定的字段和具体原因', () => {
  const report = saltTestResult({ tokenId: 'A', state: 'occupation_pending', error: 'HP 已归零，归属仍在更新' });
  assert.equal(report.status, 'warning');
  assert.equal(report.verificationRequired, true);
  assert.deepEqual(report.verificationDetails, ['HP 已归零，归属仍在更新']);
});

test('下一批只选队友时，原账号第二轮个人已结算但没有扣血也要保持停攻', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile(5) } });
  seedAtTarget(sim, 'A', { state: 'attack_unknown', zeroHpRounds: 1,
    pendingAttack: { round: 2, targetId: '1_2', aBBefore: 1, dBefore: 0, hpBefore: 5, requestAt: sim.now - 7000 } });
  sim.roles.A = { ...atTarget, aB: 2, d: 0 };
  const coordinator = await runBatch(sim, sim.makeRunner('C', { legionID: 7 }));
  const a = sim.records.get('bf-sim-1', 'A');
  assert.equal(a.state, 'blocked');
  assert.equal(a.zeroHpRounds, 2);
  assert.equal(a.attackHistory[0].hpDelta, 0);
  assert.equal(coordinator.getTargetVerificationFreeze('bf-sim-1', 7, '1_2').roleCodeId, 'A');
  assert.equal(attacks(sim).length, 0);
});

test('抵达时零 HP 且已由第三方接手，按行军前的归属识别换点', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile(0, 9), '1_1': tile(1) } });
  seedAtTarget(sim, 'A');
  const a = sim.makeRunner('A', atTarget);
  await runBatch(sim, a);
  assert.deepEqual(attacks(sim).map(call => call.params.buildingId), ['1_1']);
  assert.equal(a.record.state, 'occupied');
});

test('V6：单批超过 12 MiB 和 30000 条仍收录，增量写入、并发刷新和结束标记连续', async () => {
  const writes = [];
  const recorder = new SaltTestDiagnosticRecorder({ storage: {
    async append(meta, chunks) { writes.push({ meta, chunks }); },
  } });
  const payload = 'x'.repeat(420);
  for (let n = 0; n < 30001; n++) recorder.record('sample', { n, payload, token: 'PRIVATE' });
  await Promise.all([recorder.flush(), recorder.flush()]);
  recorder.record('after-limit', { n: 30001 });
  await recorder.finish([{ state: 'occupied' }]);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].chunks[0].start, 30001);
  assert.equal(writes[1].chunks.length, 1);
  const run = await recorder.snapshot();
  assert.ok(run.bytes > 12 * 1024 * 1024);
  assert.equal(run.droppedEvents, 0);
  assert.equal(run.eventCount, 30003);
  assert.equal(run.events.length, run.eventCount);
  assert.ok(run.events.every((entry, i) => entry.index === i + 1));
  assert.notEqual(run.events[0].token, 'PRIVATE');
  assert.deepEqual(run.events.slice(-2).map(e => e.event), ['after-limit', 'batch.finished']);
  assert.ok(run.finishedAt);
});

test('V6：写入失败时可以导出，重试包含原分块，保存期间新增事件只写一次', async () => {
  let fail = true;
  let release;
  let started;
  const writing = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const attempts = [];
  const recorder = new SaltTestDiagnosticRecorder({ storage: { async append(meta, chunks) {
    attempts.push({ meta, ranges: chunks.map(c => [c.start, c.count]) });
    if (fail) throw new Error('QuotaExceededError');
    if (attempts.length === 2) { started(); await gate; }
  } } });
  recorder.record('one');
  await recorder.flush();
  assert.match(recorder.status().storageWarning, /保存失败/);
  assert.deepEqual((await recorder.snapshot()).events.map(e => e.event), ['one']);
  fail = false;
  recorder.record('two');
  const second = recorder.flush();
  await writing;
  recorder.record('three');
  const third = recorder.flush();
  release();
  await Promise.all([second, third]);
  assert.deepEqual(attempts.map(a => a.ranges), [[[0, 1]], [[0, 1], [1, 1]], [[2, 1]]]);
  assert.equal(recorder.status().storageWarning, '');
  assert.equal(recorder.status().droppedEvents, 0);
  assert.deepEqual((await recorder.snapshot()).events.map(e => e.event), ['one', 'two', 'three']);
});

test('V6：序列化异常单独计数，后续事件继续记录', async () => {
  const recorder = new SaltTestDiagnosticRecorder({ storage: { async append() {} } });
  recorder.record('first');
  recorder.record('broken', { get invalid() { throw Error('unreadable'); } });
  recorder.record('last');
  await recorder.flush();
  const run = await recorder.snapshot();
  assert.equal(run.droppedEvents, 1);
  assert.deepEqual(run.events.map(e => [e.index, e.event]), [[1, 'first'], [3, 'last']]);
});

function combatSnapshot() {
  const tile = { id: '1_2', type: 1, hP: 1, maxHP: 1, belongsLegionId: -1,
    memberV2: { A: 1795867396, P: 1795867396 }, battleQueue: { 15: 1795867396 } };
  const position = { x: 1, y: 2 };
  return { buildingData: { '1_2': tile }, roles: {
    A: { state: 'idle', legionID: 7, position, aB: 0, d: 0 },
    P: { state: 'combat', legionID: 7, position, aB: 0, d: 0 },
  } };
}

test('V6：友方等待须匹配同点攻击许可、唯一交战角色及驻守。未知队列和敌方仍拦截', () => {
  const coordinator = new SaltTestCoordinator();
  const snapshot = combatSnapshot();
  const tile = snapshot.buildingData['1_2'];
  const inspect = () => coordinator.inspectOccupancy('bf', 7, '1_2', snapshot);
  assert.equal(inspect().reason, 'building-occupant-legion-unverifiable');
  coordinator.registerRole({ battlefieldId: 'bf', legionId: 7, roleCodeId: 'P' });
  coordinator.claimTarget('bf', 7, '2_1', 'P');
  coordinator.tryAcquireAttackPermit('bf', 7, '2_1', 'P', 1);
  assert.equal(inspect().waitForTeammate, false);
  coordinator.releaseAttackPermit('bf', 7, '2_1', 'P');
  coordinator.claimTarget('bf', 7, '1_2', 'P');
  coordinator.tryAcquireAttackPermit('bf', 7, '1_2', 'P', 1);
  assert.equal(inspect().reason, 'teammate-in-combat');
  assert.equal(inspect().blocked, true);
  coordinator.releaseAttackPermit('bf', 7, '1_2', 'P');
  assert.equal(inspect().waitForTeammate, true);
  tile.battleQueue = { 16: 1795867403 };
  assert.equal(inspect().waitForTeammate, false);
  coordinator.tryAcquireAttackPermit('bf', 7, '1_2', 'P', 1);
  snapshot.roles.X = { legionID: 9, position: { x: 1, y: 2 }, state: 'idle' };
  assert.equal(inspect().reason, 'other-legion-occupant-detected');
  delete snapshot.roles.X.legionID;
  assert.equal(inspect().reason, 'role-legion-unverifiable');
  delete snapshot.roles.X;
  tile.memberV2.Q = 1795867403;
  assert.equal(inspect().reason, 'building-occupant-legion-unverifiable');
  delete tile.memberV2.Q;
  tile.battleQueue[17] = 1795867404;
  assert.equal(inspect().reason, 'building-occupant-legion-unverifiable');
  delete tile.battleQueue[17];
  delete tile.memberV2.P;
  assert.equal(inspect().waitForTeammate, false);
  snapshot.roles.P.state = 'idle';
  assert.equal(inspect().waitForTeammate, false);
});

async function runWithCombatPeer(outcome) {
  const snapshot = combatSnapshot();
  const tile = snapshot.buildingData['1_2'];
  const sim = createSimulation({ buildings: snapshot.buildingData, roles: snapshot.roles });
  const coordinator = new SaltTestCoordinator();
  snapshot.rolesSnapshotComplete = true;
  const assignment = coordinator.selectTarget({ battlefieldId: 'bf-sim-1', legionId: 7, roleCodeId: 'P',
    role: { ...snapshot.roles.P, position: { x: 2, y: 2 } }, snapshot });
  assert.equal(assignment.target?.buildingId, '1_2');
  seedAtTarget(sim, 'A', { pendingAttack: null });
  const runner = sim.makeRunner('A', { legionID: 7 }, { coordinator });
  const baseSleep = runner.sleep;
  let polls = 0;
  let releases = 0;
  const connect = runner.connect;
  runner.connect = async (...args) => {
    const session = await connect(...args);
    session.close = () => { releases++; };
    return session;
  };
  runner.sleep = async (delay, signal) => {
    if ([2000, 4000, 8000].includes(delay)) {
      polls++;
      assert.ok(releases >= polls);
      assert.equal(sim.calls.filter(c => c.cmd === 'war_startattackbuilding').length, 0);
      if (polls === 2 && outcome !== 'stalled') {
        if (outcome === 'stopped') sim.controller.abort();
        else {
          tile.battleQueue = {};
          sim.roles.P.state = 'idle';
          coordinator.releaseAttackPermit('bf-sim-1', 7, '1_2', 'P');
          if (outcome === 'captured') { tile.hP = 0; tile.belongsLegionId = 7; }
        }
      }
    }
    await baseSleep(delay, signal);
  };
  await runner.run();
  const log = await sim.diagnostic.snapshot();
  await sim.diagnostic.flush();
  assert.ok(log.events.some(e => e.event === 'occupation.teammate.wait'));
  assert.equal(sim.calls.filter(c => ['war_startmarch', 'war_speedup'].includes(c.cmd)).length, 0);
  assert.equal(coordinator.getGroup('bf-sim-1', 7).blockedTargets.size, 0);
  return { runner, sim, polls, log, attacks: sim.calls.filter(c => c.cmd === 'war_startattackbuilding').length };
}

test('V6：同团队友交战时原地等待并让出连接，结算后按新快照攻击', async () => {
  const { runner, attacks, polls } = await runWithCombatPeer('cleared');
  assert.equal(runner.record.state, 'occupied');
  assert.equal(attacks, 1);
  assert.equal(polls, 2);
});

test('V6：等待中己方已占领或收到停止信号，均不再发攻', async () => {
  const captured = await runWithCombatPeer('captured');
  assert.equal(captured.runner.record.state, 'occupied');
  assert.equal(captured.attacks, 0);
  const stopped = await runWithCombatPeer('stopped');
  assert.equal(stopped.runner.record.state, 'stopped');
  assert.equal(stopped.attacks, 0);
});

test('V6：友方队列长期无进展时保留目标并报告警告，可以在下一批重新核验', async () => {
  const { runner, sim, attacks, log } = await runWithCombatPeer('stalled');
  assert.equal(runner.record.state, 'teammate_pending');
  assert.equal(saltTestResult(runner.record).status, 'warning');
  assert.equal(runner.record.target.buildingId, '1_2');
  assert.equal(runner.record.pendingAttack, null);
  assert.equal(attacks, 0);
  assert.ok(log.events.some(e => e.event === 'occupation.teammate.timeout' && e.waitedMs >= 30000));
  sim.roles.P.state = 'idle';
  sim.buildings['1_2'].battleQueue = {};
  const next = sim.makeRunner('A', { legionID: 7 });
  await next.run();
  assert.equal(next.record.state, 'occupied');
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startattackbuilding').length, 1);
  await sim.diagnostic.flush();
});

test('V7：同团真人和多条战斗记录只读等待，缺失成员及外团分别判定', () => {
  const view = combatSnapshot();
  view.rolesSnapshotComplete = true;
  const building = view.buildingData['1_2'];
  const inspect = () => inspectBuildingOccupancy('1_2', 7, view);
  assert.equal(inspect().evidence.basis, 'roster-and-position');
  building.battleQueue[16] = 1795867397;
  assert.equal(inspect().waitForTeammate, false);
  view.roles.X = { ...view.roles.P };
  building.memberV2.X = 1795867397;
  assert.equal(inspect().waitForTeammate, true);
  building.battleQueue = {};
  assert.equal(inspect().waitForTeammate, true);
  building.memberV2.unresolved = 1;
  assert.equal(inspect().reason, 'building-occupant-legion-unverifiable');
  view.roles.X.legionID = 99;
  assert.equal(inspect().reason, 'other-legion-in-building-field');
  delete building.memberV2.X;
  assert.equal(inspect().reason, 'other-legion-occupant-detected');
  building.memberV2 = null;
  delete view.roles.X;
  assert.equal(inspect().blocked, true);
});

test('V7：队友观察合并，只累计有效采样间隔，慢连接和短暂未知均不拉黑目标', async () => {
  const snapshot = combatSnapshot();
  snapshot.buildingData['1_2'].memberV2.unresolved = 111;
  const sim = createSimulation({ buildings: snapshot.buildingData, roles: snapshot.roles });
  const runner = sim.makeRunner('A', { legionID: 7 });
  const ready = await runner.open();
  const open = runner.open.bind(runner);
  let probes = 0;
  runner.open = async () => { sim.now += 31000; probes++; return open(); };
  const waiters = Array.from({ length: 23 }, () => ({ current: ready }));
  const done = await Promise.all(waiters.map(ref => runner.waitForTargetTurn(ref, '1_2', 1, 'unresolved', {})));
  assert.ok(done.every(v => v === false));
  assert.equal(probes, 5); // 2 + 4 + 8 + 8 + 8 seconds across the entire group
  const group = runner.coordinator.getGroup(ready.battlefieldId, 7);
  assert.equal(group.blockedTargets.size, 0);
  assert.equal(group.observers.size, 0);
  assert.equal(sim.calls.length, 0);
  const samples = (await sim.diagnostic.snapshot()).events.filter(e => e.event === 'occupation.teammate.sample');
  assert.deepEqual(samples.map(e => e.observedMs), [2000, 6000, 14000, 22000, 30000]);
  await sim.diagnostic.flush();
});

test('V7：切换受阻目标前等待本人空闲，复用连接，仅空闲后向新点行军', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile(4), '1_1': tile(1) }, marchDurationMs: 1000 });
  seedAtTarget(sim, 'A');
  sim.roles.enemy = { state: 'idle', position: atTarget.position, legionID: 12 };
  const runner = sim.makeRunner('A', atTarget, { enableAcceleration: false });
  const connect = runner.connect;
  let since, atMarch, opened = 0;
  runner.connect = async (...args) => {
    opened++;
    const session = await connect(...args), refresh = session.refresh, send = session.send;
    session.refresh = async () => {
      if (runner.record?.excluded?.includes('1_2') && !runner.record.marchIntentAt) {
        since ??= sim.now;
        sim.roles.A.state = sim.now - since < 3000 ? 'combat' : 'idle';
      }
      return refresh();
    };
    session.send = async (cmd, params) => {
      if (cmd === 'war_startmarch') {
        assert.equal(session.role.state, 'idle');
        atMarch = { at: sim.now, opened };
      }
      return send(cmd, params);
    };
    return session;
  };
  await runner.run();
  assert.equal(runner.record.state, 'occupied');
  assert.deepEqual(atMarch, { at: since + 3000, opened: 1 });
  assert.deepEqual(sim.calls.filter(c => c.cmd === 'war_startmarch').map(c => c.params.target), [{x:1,y:1}]);
  assert.equal(runner.record.attempts, 1);
  await sim.diagnostic.flush();
});

test('V7：初次入口两次超时单独计数，持续繁忙收敛为警告，零补发', async () => {
  const sim = createSimulation({ buildings: { '1_1': tile(1) } });
  seedAtTarget(sim, 'A', { target: null, marchIntentAt: null, marchAccepted: false });
  const runner = sim.makeRunner('A', { ...atTarget, state: 'combat' });
  const connect = runner.connect;
  let opens = 0;
  runner.connect = (...args) => ++opens < 3 ? Promise.reject(new Error('legion_getbattlefield timeout')) : connect(...args);
  await runBatch(sim, runner);
  assert.equal(opens, 4); // two timeouts, discovery, then execution
  assert.equal(runner.record.state, 'idle_pending');
  assert.equal(runner.record.entryFailures, 2);
  assert.equal(runner.record.attempts, 1);
  assert.equal(saltTestResult(runner.record).status, 'warning');
  assert.deepEqual(sim.calls, []);
  sim.roles.A.state = 'idle';
  const next = sim.makeRunner('A', atTarget, { enableAcceleration: false });
  await next.run();
  assert.equal(next.record.state, 'occupied');
  await sim.diagnostic.flush();
});

test('V7：分块提交才释放内存，运行中导出锁定水位，配额失败保留尾部，结束标记唯一', async () => {
  let disk = [], refuse = false, release;
  const store = {
    async append(meta, chunks) {
      if (refuse) throw Error('QuotaExceededError');
      disk.push(...chunks);
    },
    async source(id, end) {
      if (release === null) await new Promise(resolve => { release = resolve; });
      return { chunks: disk.filter(c => c.start < end) };
    },
  };
  const recorder = new SaltTestDiagnosticRecorder({ storage: store });
  recorder.record('first');
  await recorder.flush();
  assert.equal(recorder.chunks.length, 0);
  release = null;
  const cut = recorder.snapshot();
  recorder.record('second');
  await recorder.flush();
  release();
  assert.deepEqual((await cut).events.map(e=>e.event), ['first']);
  refuse = true;
  recorder.record('third');
  await recorder.flush();
  assert.equal(recorder.persistedEvents, 2);
  assert.equal(recorder.chunks.length, 1);
  assert.equal((await recorder.snapshot()).events.length, 3);
  refuse = false;
  await recorder.finish([]);
  recorder.record('late-notify');
  await recorder.finish([]);
  assert.deepEqual((await recorder.snapshot()).events.map(e=>e.event), ['first','second','third','batch.finished']);
  assert.equal(recorder.chunks.length, 0);
  assert.equal(recorder.data.droppedEvents, 0);
});

test('V7：诊断差异可恢复目标建筑、角色变更和删除，跨战场独立，损坏引用可检出', async () => {
  const roles = Object.fromEntries(Array.from({length:521}, (_,i)=>[i,{state:'idle',legionID:i===520?9:7,position:{x:1,y:2}}]));
  const evidence = saltTestBattlefieldEvidence({roles}, '0');
  assert.equal(evidence.roleOccupancySummary.length,evidence.roleCount);
  assert.equal(evidence.roleOccupancySummary.at(-1).legionID,9);
  const recorder = new SaltTestDiagnosticRecorder({ storage: { async append() {} } });
  const frames = [];
  for (const field of ['bf1','bf2']) {
    let view = { id: field, buildingData: { '1_2': tile(), '2_2': tile() }, roleCount: 70,
      roleOccupancySummary: Array.from({length:70}, (_,i)=>({roleCodeId:i,state:'idle',legionID:7})) };
    for (let n=0;n<70;n++) {
      view = structuredClone(view);
      view.buildingData['1_2'].hP = 71-n;
      if (n===1) delete view.buildingData['2_2'];
      if (n===2) view.buildingData['1_2'].memberV2 = null;
      frames.push(view);
      recorder.record('battlefield.packet',{ battlefieldId:field, battlefield:view });
    }
  }
  await recorder.flush();
  const events = (await recorder.snapshot()).events;
  assert.ok(events.filter(e=>e.battlefieldDelta).length>100);
  assert.ok(events[70].battlefield);
  assert.deepEqual(expandSaltTestEvents(events).map(e=>e.battlefield),frames);
  assert.throws(()=>expandSaltTestEvents(events.slice(1)),/基准/);
});

// Load the actual task and transport with just the browser-only logger stubbed (same setup as saltOnceTransport).
const { registerHooks } = await import('node:module');
const loggerHook = registerHooks({ resolve(specifier, context, next) {
  if (specifier.endsWith('/logger.js')) return { url: 'data:text/javascript,' + encodeURIComponent(
    'const log=new Proxy({}, {get:()=>()=>{}}); export {log as wsLogger, log as gameLogger};'), shortCircuit: true };
  return next(specifier, context);
} });
const { SaltTestClient, openSaltTestSession } = await import('../src/utils/saltTest/session.js');
const { createSaltTestSlotQueue } = await import('../src/utils/batch/tasksSaltTest.js');
const { createConnectionSlots } = await import('../src/utils/batch/connectionSlots.js');
loggerHook.deregister();

function entryBody() {
  return {roleCodeId:'A', battlefieldId:'bf', battlefield:{id:'bf',confId:57,state:'started',legions:{7:{}},marches:{},
    roles:{A:{...atTarget, codeIdV2:'A'}},buildingData:{'1_2':tile()}}};
}
async function mockSession(enter, refresh = entryBody, expectedRoleId) {
  const calls = [];
  let socket, time = 100;
  class Fake {
    constructor() { socket = this; this.seq = 0; this.connected = true; }
    init() { this.onConnect(); }
    setMessageListener(fn) { this.onPacket = fn; }
    async sendWithPromise(cmd) { this.seq++; calls.push(cmd); return cmd === 'war_enterbattlefield' ? enter : refresh(); }
    disconnect() { this.connected = false; }
  }
  const session = await openSaltTestSession({token:'offline',info:{battlefieldId:'bf',sid:1},signal:new AbortController().signal,
    Client:Fake,expectedRoleId,now:()=>time});
  return {session,calls,socket,advance:ms=>{time+=ms;}};
}

test('V7：全量进场快照只复用一次，缺图回退、推送后失效、过期失效、角色或战场错配停止', async () => {
  const a = await mockSession(entryBody());
  assert.deepEqual(a.calls,['war_enterbattlefield']);
  assert.equal(a.session.takeInitialRole().state, 'idle');
  assert.equal(a.session.takeInitialRole(), null);
  await a.session.refresh();
  assert.deepEqual(a.calls,['war_enterbattlefield','war_getbattlefieldinfo']);
  a.session.close();
  const b = await mockSession({roleCodeId:'A'});
  assert.deepEqual(b.calls,['war_enterbattlefield','war_getbattlefieldinfo']);
  assert.ok(b.session.takeInitialRole());
  b.session.close();
  const c = await mockSession(entryBody());
  c.socket.onPacket({cmd:'war_endmarchnotify',body:{battlefield:{roles:{A:{state:'combat'}}}}});
  assert.equal(c.session.takeInitialRole(),null);
  c.session.close();
  const stale = await mockSession(entryBody());
  stale.advance(1010);
  assert.equal(stale.session.takeInitialRole(),null);
  stale.session.close();
  await assert.rejects(mockSession(entryBody(),entryBody,'X'),/角色身份/);
  await assert.rejects(mockSession({...entryBody(),battlefieldId:'other'}),/战场响应身份/);
  await assert.rejects(mockSession({roleCodeId:'A'},()=>({battlefield:{roles:{B:{}}}})),/完整地图/);
  await assert.rejects(mockSession({battlefield:{id:'bf',state:'ended'}}),e=>e.battlefieldEnded);
});

test('V7：广播和未编号的他人同名回包不能确认本号写操作，匹配本号及目标后才结算', async () => {
  const traces = [];
  const client = new SaltTestClient({url:'wss://offline.invalid',hint:1,diagnostic:{record:(e,d)=>traces.push([e,d])}});
  client.connected = true; client.socket = {close() {}}; client.roleCodeId='A';
  try {
    for (const [cmd,params,valid,invalid] of [
      ['war_startattackbuilding',{buildingId:'1_2'},{roleCodeId:'A',buildingId:'1_2'},{roleCodeId:'B',buildingId:'1_2'}],
      ['war_speedup',{marchId:11},{marchId:11,battlefield:{roles:{A:{}}}},{marchId:22,battlefield:{roles:{A:{}}}}],
      ['war_startmarch',{target:{x:1,y:2}},{marchId:11,battlefield:{marches:{11:{codeId:'A',to:{x:1,y:2}}}}},
        {marchId:11,battlefield:{marches:{11:{codeId:'A',to:{x:2,y:1}}}}}],
      ['war_setbattleteam',{},{roleCodeId:'A',battlefield:{roles:{A:{state:'idle'}}}},{roleCodeId:'B',battlefield:{roles:{B:{}}}}],
    ]) {
      const wait = client.sendWithPromise(cmd,{...params,battlefieldId:'bf'});
      const seq = client.seq;
      client._handlePromiseResponse({cmd:'war_endattackbuildingnotify',resp:seq});
      client._handlePromiseResponse({cmd:'war_invitejointeamresp',body:{}});
      client._handlePromiseResponse({cmd:cmd+'resp',body:{...invalid,battlefieldId:'bf'}});
      assert.ok(client.promises[seq]);
      client._handlePromiseResponse({cmd:cmd+'resp',body:{...valid,battlefieldId:'bf'}});
      await wait;
      assert.equal(client.promises[seq],undefined);
    }
    const denied = client.sendWithPromise('war_startmarch',{battlefieldId:'bf'});
    client._handlePromiseResponse({cmd:'',resp:client.seq, code:3000220});
    await assert.rejects(denied,e=>e.serverRejected && e.code===3000220);
    assert.equal(traces.filter(([e])=>e==='transport.notify').length,4);
    assert.equal(traces.filter(([e])=>e==='transport.unsolicited').length,4);
    assert.equal(traces.filter(([e])=>e==='response.unverified-identity').length,4);
    assert.equal(traces.filter(([e])=>e==='response.without-unique-command-match').length,0);
  } finally { client.disconnect(); }
});

test('V7：24 个账号共用 3 个实际连接槽，逐号核验和交棒，每人一次且无悬挂许可', async () => {
  const sim = createSimulation({buildings:{'1_2':tile(40)}});
  const slots = createConnectionSlots();
  const queue = createSaltTestSlotQueue(slots,()=>3,id=>slots.release(id));
  let peak = 0;
  const runners = Array.from({length:24},(_,i)=>{
    const id = String(i+1);
    seedAtTarget(sim,id);
    const r = sim.makeRunner(id,atTarget,{maxRoundsPerTarget:1});
    const connect = r.connect;
    r.connect = async (...args) => {
      await queue.acquire(id,sim.controller.signal);
      peak = Math.max(peak, slots.active);
      const session = await connect(...args);
      session.close = () => queue.release(id);
      return session;
    };
    return r;
  });
  const coord = await runBatch(sim,...runners);
  assert.equal(peak,3);
  assert.equal(slots.active,0);
  assert.equal(sim.buildings['1_2'].hP,16);
  assert.deepEqual(attacks(sim).map(c=>c.id).sort(),runners.map(r=>r.tokenId).sort());
  const group=coord.getGroup('bf-sim-1',7);
  assert.equal(group.turns.size,0);
  assert.equal(group.inFlightAttacks.size,0);
  assert.ok(runners.every(r=>r.record.state==='round_limit' && !r.record.pendingAttack));
  await sim.diagnostic.flush();
});

test('V7：等待槽位时取消即移除，保留其他任务占用与等候顺序', async () => {
  const slots = createConnectionSlots(), queue=createSaltTestSlotQueue(slots,()=>1,id=>slots.release(id));
  slots.reserve('external');
  const ctrl = new AbortController(), stop=new AbortController(), order=[];
  const ids=['one','skip','two'];
  const waiting=ids.map(id=>queue.acquire(id,id==='skip'?stop.signal:ctrl.signal).then(()=>{
    order.push(id);queue.release(id);
  }));
  stop.abort();
  await assert.rejects(waiting[1],/停止/);
  assert.ok(slots.has('external'));
  queue.release('external');
  await Promise.all([waiting[0],waiting[2]]);
  assert.deepEqual(order,['one','two']);
  assert.equal(slots.active,0);
});

test('V7：两次进场超时后仍有独立的业务重试，短暂只读失败后完成且只发攻一次', async () => {
  const sim = createSimulation({buildings:{'1_2':tile(1)}});
  seedAtTarget(sim,'A');
  const runner=sim.makeRunner('A',atTarget);
  const connect=runner.connect;
  let opens=0, reads=0;
  runner.connect=async (...args)=>{
    if (++opens<=2) throw new Error('legion_getbattlefield timeout');
    const session=await connect(...args), refresh=session.refresh;
    session.refresh=async ()=>{
      if (++reads===1) throw new Error('只读刷新超时');
      return refresh();
    };
    return session;
  };
  await runner.run();
  assert.equal(runner.record.state,'occupied');
  assert.equal(runner.record.entryFailures,2);
  assert.equal(runner.record.attempts,2);
  assert.equal(attacks(sim).length,1);
  await sim.diagnostic.flush();
});

test('V7：已确认行军且本人到点后暂处战斗，等待空闲再续攻，不重复行军或加速', async () => {
  const sim=createSimulation({buildings:{'1_2':tile(1)}});
  seedAtTarget(sim,'A');
  const runner=sim.makeRunner('A',{...atTarget,state:'combat'});
  const sleep=runner.sleep;
  runner.sleep=async (ms,signal)=>{await sleep(ms,signal);sim.roles.A.state='idle';};
  await runner.run();
  assert.equal(runner.record.state,'occupied');
  assert.deepEqual(sim.calls.map(c=>c.cmd),['war_startattackbuilding']);
  await sim.diagnostic.flush();
});

function seededRandom(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

function allocationSim(count, siteIds, options = {}) {
  const sim = createSimulation({ buildings: Object.fromEntries(siteIds.map((id, i) =>
    [id, { ...tile(100), point: i * 70 }])), ...options });
  const runners = Array.from({ length: count }, (_, i) =>
    sim.makeRunner(String(i + 1), { state: 'idle', legionID: 7 }, { enableAcceleration: false, maxRoundsPerTarget: 1 }));
  return { sim, runners };
}

for (const [sites, expected] of [[['1_1', '1_2', '2_1'], [5, 5, 5]],
  [['1_1', '1_2', '2_1', '3_2'], [3, 4, 4, 4]]]) {
  test(`V8：15 号在 ${sites.length} 个同级目标均衡、不同 point 不影响，所有分配先于首个行军`, async () => {
    const play = async (seed, reverse = false) => {
      const { sim, runners } = allocationSim(15, sites, { onSend({ cmd }) {
        if (['war_startmarch', 'war_startattackbuilding'].includes(cmd)) {
          assert.equal(sim.records.listBattlefield('bf-sim-1').filter(r => r.initialTargetAssignment).length, 15);
        }
      } });
      if (reverse) runners.reverse();
      const co = await runSaltTestBatch(runners, sim.controller.signal, { random: seededRandom(seed), diagnostic: sim.diagnostic });
      const log = (await sim.diagnostic.snapshot()).events;
      const allocated = log.filter(e => e.event === 'allocation.assignment');
      assert.equal(allocated.length, 15);
      assert.deepEqual(sim.calls.filter(c => c.cmd === 'war_startmarch').map(c => c.id),
        allocated.map(e => e.roleCodeId));
      assert.ok(allocated[0].index > log.filter(e => e.event === 'allocation.discovery.completed').at(-1).index);
      assert.ok(allocated.at(-1).index < log.find(e => e.event === 'march.intent.saved').index);
      assert.deepEqual(Object.values(allocated[0].counts).sort((a, b) => a - b), expected);
      assert.ok(runners.every(r => r.record.initialTargetAssignment.dispatchedAt != null));
      assert.ok(co.summarize()['bf-sim-1']['7'].targets.every(t => t.inFlight === 0));
      await sim.diagnostic.flush();
      return runners.map(r => r.record.initialTargetAssignment.buildingId);
    };
    assert.deepEqual(await play(32), await play(32));
    await play(21, true);
  });
}

test('V8：唯一期望类型接收全部账号，首选组内部遵守跳数、前瞻、距离和中立归属', async () => {
  const { sim, runners } = allocationSim(8, ['1_1', '1_2', '2_1']);
  sim.buildings['1_1'].type = 6;
  await runSaltTestBatch(runners, sim.controller.signal, { random: seededRandom(2) });
  assert.ok(runners.every(r => r.record.initialTargetAssignment.buildingId === '1_1'));
  const a = { buildingId: 'A', score: 30, buildingHops: 1, lookaheadBestScore: 100,
    lookaheadHighCount: 3, distance: 3, belongsLegionId: -1 };
  for (const lower of [{ score: 10 }, { buildingHops: 2 }, { lookaheadBestScore: 80 },
    { lookaheadHighCount: 2 }, { distance: 8 }, { belongsLegionId: 123 }]) {
    const b = { ...a, ...lower, buildingId: 'B', mapPoints: 10000 };
    assert.ok(compareTargetPriority(a, b) < 0);
    assert.equal(chooseBalanced([a, b], id => id === 'A' ? 15 : 0, seededRandom(1)), a);
  }
  await sim.diagnostic.flush();
});

test('V8：每个账号只从自身的合法候选分配，排除目标和被阻断的路线不能补人数', async () => {
  const { sim, runners } = allocationSim(6, ['1_1', '1_2', '2_1']);
  const c = new SaltTestCoordinator({ random: seededRandom(19) });
  for (const r of runners) {
    r.coordinator = c;
    const session = await r.open();
    await r.discover(session);
    session.close();
    // Coordinate and ownership belong to the group. Each explicit rejection belongs to its actor.
    if (r.tokenId === '1') r.save({ excluded: ['1_2', '2_1'] });
    if (r.tokenId === '2') r.save({ excluded: ['1_1', '2_1'] });
  }
  const group = c.getGroup('bf-sim-1', 7);
  c.allocateInitial(group, runners);
  assert.deepEqual(runners.slice(0, 2).map(r => r.record.initialTargetAssignment.candidateIds), [['1_1'], ['1_2']]);
  const result = c.candidatesFor({ ...runners[2].record, snapshot: group.sharedBattlefield,
    role: { ...atTarget, position: { x: 200, y: 200 } } });
  assert.deepEqual(result.eligible, []);
  assert.equal(attacks(sim).length, 0);
  await sim.diagnostic.flush();
});

test('V8：共同快照只采纳同身份的完整新帧，保留删除、未知HP、阵营和强攻点隔离', async () => {
  const c = new SaltTestCoordinator();
  const g = c.registerRole({ battlefieldId: 'bf', legionId: 7, roleCodeId: 'A' });
  c.registerRole({ battlefieldId: 'bf', legionId: 7, roleCodeId: 'B' });
  const base = { id: 'bf', confId: 1, version: 20, state: 'started', marches: {},
    buildingData: { '2_2': tile(20, 7, 4), '1_2': { ...tile(6), point: 51 }, '1_1': tile(2) },
    roles: { A: { ...atTarget, aB: 9, token: 'private' }, B: { ...atTarget, position: { x: 2, y: 2 } } },
    legions: { 7: { strongholdId: '2_2' } } };
  const frame = (id, order, bf) => ({ battlefieldId: 'bf', sourceRoleCodeId: id, order,
    observedAt: order * 1000, revision: 1, snapshot: publicBattlefieldView(bf) });
  const old = frame('A', 1, base);
  assert.equal(c.updateShared(g, 'A', old), true);
  const state = c.targetState(g, '1_2');
  assert.deepEqual([state.type, state.point, state.hP, state.maxHP], [1, 51, 6, 6]);
  assert.equal(g.sharedBattlefield.roles.A.aB, undefined);
  assert.equal(g.sharedBattlefield.roles.A.token, undefined);
  const next = structuredClone(base);
  next.buildingData['1_1'] = null;
  next.buildingData['1_2'] = { type: 1, point: 51, belongsLegionId: 7 };
  next.roles.A.position = { x: 4, y: 7 };
  assert.equal(c.updateShared(g, 'B', frame('B', 4, next)), true);
  assert.deepEqual([g.strongholdId, state.hP, state.belongsLegionId], ['2_2', null, 7]);
  assert.deepEqual(g.sharedBattlefield.roles.A.position, { x: 4, y: 7 });
  assert.equal(g.sharedBattlefield.roles.B.legionID, 7);
  assert.equal(c.updateShared(g, 'A', old), false);
  assert.equal(c.updateShared(g, 'A', frame('A', 5, { ...base, version: 19 })), false);
  assert.equal(g.sharedBattlefield.buildingData['1_1'], null);
  delete next.buildingData['1_1'];
  c.updateShared(g, 'B', frame('B', 6, next));
  assert.equal(g.sharedBattlefield.buildingData['1_1'], null);
  c.markCaptureConfirmed('bf', 7, '1_2', { roleCodeId: 'A' });
  assert.equal(g.sharedBattlefield.confirmedOccupied.has('1_2'), true);
  const other = c.registerRole({ battlefieldId: 'bf', legionId: 9, roleCodeId: 'Z' });
  assert.equal(c.updateShared(other, 'Z', frame('A', 7, base)), false);
  assert.equal(other.sharedBattlefield, null);
  assert.equal(c.getGroup('bf2', 7).sharedBattlefield, null);
  const partial = frame('A', 8, next);
  partial.snapshot.rolesSnapshotComplete = false;
  assert.equal(c.updateShared(g, 'A', partial), false);
  assert.equal(g.sharedBattlefield.order, 6);
  const conflict = structuredClone(next); conflict.legions[7].strongholdId = '4_4';
  c.updateShared(g, 'B', frame('B', 9, conflict));
  assert.equal(g.strongholdId, null);
});

test('V8：大本营证据冲突或本人完整回包缺失，首个行军前关闭', async () => {
  for (const missing of [false, true]) {
    const { sim, runners: [runner] } = allocationSim(1, ['1_1']);
    if (missing) {
      const connect = runner.connect;
      runner.connect = async (...args) => {
        const session = await connect(...args);
        Object.defineProperty(session, 'fullObservation', { get: () => null });
        return session;
      };
    } else sim.buildings['1_2'] = tile(2, 7, 4);
    await runBatch(sim, runner);
    assert.equal(runner.record.initialTargetAssignment, undefined);
    assert.equal(sim.calls.some(c => ['war_startmarch', 'war_startattackbuilding'].includes(c.cmd)), false);
    await sim.diagnostic.flush();
  }
});

test('V8：分配写到一半遇到配额错误时零行军，重载保留已落盘的抽签', async () => {
  let fault = false;
  const storage = memoryStorage(), put = storage.setItem;
  storage.setItem = (key, value) => {
    if (fault && Object.values(JSON.parse(value)).filter(row => row.initialTargetAssignment).length >= 2) throw Error('QuotaExceededError');
    put(key, value);
  };
  const { sim, runners } = allocationSim(4, ['1_1', '1_2'], { storage });
  fault = true;
  await assert.rejects(runSaltTestBatch(runners, sim.controller.signal, { random: seededRandom(7) }), /Quota/);
  assert.equal(sim.calls.some(c => c.cmd === 'war_startmarch'), false);
  const existing = sim.records.listBattlefield('bf-sim-1').find(r => r.initialTargetAssignment);
  fault = false;
  const next = runners.map(r => sim.makeRunner(r.tokenId, { legionID: 7 }, { maxRoundsPerTarget: 1, enableAcceleration: false }));
  await runSaltTestBatch(next, sim.controller.signal, { random: seededRandom(2), diagnostic: sim.diagnostic });
  const restored = sim.records.get('bf-sim-1', existing.roleCodeId).initialTargetAssignment;
  assert.equal(restored.allocationId, existing.initialTargetAssignment.allocationId);
  assert.equal(restored.buildingId, existing.initialTargetAssignment.buildingId);
  assert.ok(next.every(runner => runner.record.initialTargetAssignment.dispatchedAt != null));
  assert.ok((await sim.diagnostic.snapshot()).events.some(e => e.event === 'allocation.assignment.restored'));
  await sim.diagnostic.flush();
});

test('V8：首次行军超时重载仍用原点，明确拒绝才记录排除并持久化候补', async () => {
  for (const uncertain of [true, false]) {
    let first = true;
    const { sim, runners: [runner] } = allocationSim(1, ['1_1', '1_2'], { onSend({ cmd }) {
      if (cmd === 'war_startmarch' && first) {
        first = false;
        throw Object.assign(Error('march'), uncertain ? { uncertain: true } : { serverRejected: true });
      }
    } });
    await runSaltTestBatch([runner], sim.controller.signal, { diagnostic: sim.diagnostic, random: seededRandom(1) });
    const saved = runner.record.initialTargetAssignment;
    if (uncertain) {
      const next = sim.makeRunner('1', { legionID: 7 });
      await runSaltTestBatch([next], sim.controller.signal, { random() { throw Error('redraw'); } });
      assert.deepEqual(next.record.initialTargetAssignment, saved);
      assert.equal(sim.calls.filter(c => c.cmd === 'war_startmarch').length, 1);
      assert.ok(next.record.marchIntentAt);
    } else {
      assert.equal(sim.calls.filter(c => c.cmd === 'war_startmarch').length, 2);
      assert.equal(saved.reason, 'rebalanced');
      assert.notEqual(saved.buildingId, saved.priorBuildingId);
      assert.ok(saved.dispatchedAt != null);
      const events = (await sim.diagnostic.snapshot()).events;
      assert.ok(events.some(e => e.event === 'allocation.assignment.invalidated'));
      assert.ok(events.some(e => e.event === 'allocation.assignment.rebalanced'));
    }
    await sim.diagnostic.flush();
  }
});

test('V8：旧版已有操作证据的记录跳过抽签，布阵完成本身仍可首次分配', () => {
  for (const r of [{ marchIntentAt: 1 }, { pendingAttack: {} }, { attackRound: 2 }, { capturePending: {} },
    { occupiedTargets: [testTarget] }, { lastAttackAcceptedAt: 2 }, { pendingAcceleration: {} },
    { state: 'waiting_arrival', target: testTarget }]) assert.equal(firstMarchStarted(r), true);
  assert.equal(firstMarchStarted({ state: 'preparing', teamReady: true, occupiedTargets: [] }), false);
});

test('V8：六方向道路 BFS、有路才相邻，仅己方动态建筑可中转且最多两跳', () => {
  assert.deepEqual(neighbors({ x: 50, y: 50 }).map(p => [p.x, p.y]),
    [[49,50],[49,49],[50,49],[50,51],[51,50],[51,49]]);
  assert.ok(!neighbors({ x: 51, y: 50 }).some(p => p.x === 52 && p.y === 49));
  const role = { legionID: 7, position: { x: 50, y: 50 } };
  const route = data => saltTestNavigationPlan(role, data).candidates.map(c => [c.buildingId, c.buildingHops, c.distance]);
  const path = { '50_51': { type: 9 }, '50_52': { type: 9 }, '50_53': tile(3) };
  assert.deepEqual(route(path), [['50_53', 1, 3]]);
  assert.deepEqual(route({ ...path, '50_52': null }), []);
  for (const owner of [-1, 9, null]) {
    assert.ok(!route({ ...path, '50_52': tile(1, owner) }).some(t => t[0] === '50_53'));
  }
  assert.deepEqual(route({ ...path, '50_52': tile(1, 7) }), [['50_53', 2, 3]]);
  assert.deepEqual(route({ ...path, '50_51': tile(1, 7), '50_52': tile(1, 7) }), []);
});

function permitFixture(count) {
  const c = new SaltTestCoordinator(), field = 'bf', legion = 7;
  const g = c.getGroup(field, legion);
  for (let i = 1; i <= count; i++) {
    const id = String(i);
    c.registerRole({ battlefieldId: field, legionId: legion, roleCodeId: id });
    c.claimTarget(field, legion, 'A', id);
  }
  return { c, g, take: (id, hp, target = 'A') => c.tryAcquireAttackPermit(field, legion, target, String(id), hp),
    release: (id, target = 'A') => c.releaseAttackPermit(field, legion, target, String(id)) };
}

for (const [hp, expected] of [[10, 5], [3, 3], [1, 1], [0, 0], [null, 0]]) {
  test(`V8：HP=${hp} 时 5 号最多 ${expected} 笔在途，重复角色不能再取许可`, () => {
    const { c, g, take } = permitFixture(5);
    const grants = [1, 2, 3, 4, 5].filter(id => take(id, hp).granted);
    assert.equal(grants.length, expected);
    if (grants.length) assert.equal(take(grants[0], hp).granted, false);
    assert.equal(take('unassigned', 20).granted, false);
    assert.equal(g.targets.get('A').inFlightAttacks.size, expected);
    c.claimTarget('bf', 7, 'B', '1');
    if (grants.length) assert.equal(take(1, 8, 'B').granted, false);
  });
}

test('V8：在途账号逐笔释放，FIFO 在容量出现时即可唤醒；停止排队后不留名额', async () => {
  const { c, g, take, release } = permitFixture(5);
  assert.ok(take(1, 2).granted && take(2, 2).granted);
  const stopped = new AbortController(), ready = [];
  const waits = [3, 4, 5].map(id => c.waitForTurn(g, 'A', String(id), stopped.signal)
    .then(() => ready.push(id)));
  release(1);
  await waits[0];
  assert.deepEqual(ready, [3]);
  assert.equal(take(4, 2).granted, false);
  assert.equal(take(3, 2).granted, true);
  assert.equal(g.targets.get('A').inFlightAttacks.size, 2);
  stopped.abort();
  const rest = await Promise.allSettled(waits.slice(1));
  assert.ok(rest.every(r => r.status === 'rejected'));
  assert.equal(g.turns.size, 0);
});

test('V8：双未决只解本人冻结，另一目标继续发攻；明确占领后不能再次取得许可', () => {
  const { c, g, take, release } = permitFixture(4);
  assert.ok(take(1, 3).granted && take(2, 3).granted);
  c.claimTarget('bf', 7, 'B', '4');
  for (const id of ['1', '2']) {
    c.markTargetVerificationPending('bf', 7, 'A', { roleCodeId: id, round: 1 });
    release(id);
  }
  assert.ok(take(4, 4, 'B').granted);
  assert.equal(take(3, 3).reason, 'target-verification-pending');
  c.clearTargetVerificationPending('bf', 7, 'A', '1');
  assert.equal(g.targets.get('A').pendingVerification.size, 1);
  assert.equal(take(3, 3).granted, false);
  c.clearTargetVerificationPending('bf', 7, 'A', '2');
  assert.ok(take(3, 3).granted);
  release(3);
  c.markCaptureConfirmed('bf', 7, 'A', { roleCodeId: '3' });
  assert.equal(take(3, 3).granted, false);
});

test('V8：同点 5 笔请求均发出后才开始结算；个人历史只入账一次', { timeout: 5000 }, async () => {
  const arrived = Promise.withResolvers();
  let outstanding = 0, peak = 0;
  const sim = createSimulation({ buildings: { '1_2': tile(10) }, async onSend({ cmd, id, roles, buildings }) {
    if (cmd !== 'war_startattackbuilding') return;
    outstanding++; peak = Math.max(peak, outstanding);
    if (outstanding === 5) arrived.resolve();
    await arrived.promise;
    roles[id].aB++;
    buildings['1_2'].hP--;
    outstanding--;
    return {};
  } });
  const runners = Array.from({ length: 5 }, (_, i) => {
    const id = String(i); seedAtTarget(sim, id);
    return sim.makeRunner(id, atTarget, { maxRoundsPerTarget: 1 });
  });
  const c = await runSaltTestBatch(runners, sim.controller.signal, { diagnostic: sim.diagnostic });
  assert.equal(peak, 5);
  assert.equal(c.getGroup('bf-sim-1', 7).attackCount, 5);
  assert.ok(runners.every(r => r.record.attackHistory.length === 1 && r.record.attackHistory[0].personalHit && !r.record.pendingAttack));
  const log = (await sim.diagnostic.snapshot()).events;
  const grants = log.filter(e => e.event === 'occupation.attack.permit.granted');
  assert.equal(grants.length, 5);
  assert.ok(grants.every(e => e.index < log.find(e => e.event === 'occupation.attack.settled').index));
  assert.equal(log.filter(e => e.event === 'occupation.attack.concurrent').length, 4);
  await sim.diagnostic.flush();
});

test('V8：实发中的一号超时冻结，同点另一号可结算，排队者释放连接；重启后本人才能核销', { timeout: 5000 }, async () => {
  const both = Promise.withResolvers(), frozen = Promise.withResolvers();
  let writes = 0, sockets = 0, closedDuringWait = false;
  const sim = createSimulation({ buildings: { '1_2': tile(2) }, async onSend({ cmd, id, roles, buildings }) {
    if (cmd !== 'war_startattackbuilding') return;
    if (++writes === 2) both.resolve();
    await both.promise;
    if (id === 'A') throw Object.assign(Error('timeout'), { uncertain: true });
    await frozen.promise;
    buildings['1_2'].hP--; roles[id].aB++; return {};
  } });
  const diag = { record(event, details) {
    sim.diagnostic.record(event, details);
    if (event === 'occupation.attack.freeze') {
      closedDuringWait = sockets <= 2;
      frozen.resolve();
    }
  } };
  const runners = ['A', 'B', 'C'].map(id => {
    seedAtTarget(sim, id);
    const r = sim.makeRunner(id, atTarget, { maxRoundsPerTarget: 1 }), open = r.connect;
    r.connect = async (...args) => {
      const session = await open(...args);
      sockets++;
      session.close = () => { sockets--; };
      return session;
    };
    return r;
  });
  const c = await runSaltTestBatch(runners, sim.controller.signal, { diagnostic: diag });
  assert.deepEqual(attacks(sim).map(x => x.id), ['A', 'B']);
  assert.ok(runners[0].record.pendingAttack);
  assert.equal(runners[1].record.attackHistory.length, 1);
  assert.equal(sockets, 0);
  assert.equal(closedDuringWait, true);
  assert.deepEqual([...c.getGroup('bf-sim-1', 7).targets.get('1_2').pendingVerification.keys()], ['A']);
  sim.roles.A.aB++; sim.buildings['1_2'].hP = 0; sim.buildings['1_2'].belongsLegionId = 7;
  const next = sim.makeRunner('A', atTarget);
  await runBatch(sim, next);
  assert.equal(next.record.pendingAttack, null);
  assert.equal(next.record.attackHistory.filter(e => e.personalHit).length, 1);
  assert.equal(attacks(sim).length, 2);
  await sim.diagnostic.flush();
});

test('V8：某号入口重试耗尽仍无法登记，整批不向部分账号提前发起首次行军', async () => {
  const { sim, runners } = allocationSim(3, ['1_1', '1_2']);
  runners[1].connect = async () => { throw Error('offline'); };
  await runBatch(sim, ...runners);
  assert.equal(sim.calls.some(c => c.cmd === 'war_startmarch'), false);
  assert.equal(runners[0].record.state, 'idle_pending');
  assert.equal(runners[2].record.initialTargetAssignment, undefined);
  await sim.diagnostic.flush();
});

test('V8：共享观察带会话读请求顺序，后续推送不会改写已采纳的独立全量帧', async () => {
  const full = entryBody();
  const a = await mockSession(full), b = await mockSession(entryBody());
  const obs = a.session.fullObservation;
  assert.ok(b.session.fullObservation.order > obs.order);
  full.battlefield.buildingData['1_2'].hP = 0;
  assert.equal(obs.snapshot.buildingData['1_2'].hP, 5);
  await a.session.refresh();
  assert.ok(a.session.fullObservation.order > b.session.fullObservation.order);
  assert.equal(obs.snapshot.roles.A.aB, undefined);
  a.session.close(); b.session.close();
});

test('V8：同点两笔已登记的战斗可并发，再出现同团真人或外团时分别观察或拦截', () => {
  const c = new SaltTestCoordinator(), snap = combatSnapshot();
  snap.rolesSnapshotComplete = true;
  const b = snap.buildingData['1_2']; b.hP = b.maxHP = 5;
  snap.roles.Q = { ...snap.roles.P };
  b.memberV2.Q = 10; b.battleQueue[16] = 1795867400;
  for (const id of ['P', 'Q']) {
    c.registerRole({ battlefieldId: 'bf', legionId: 7, roleCodeId: id });
    c.claimTarget('bf', 7, '1_2', id);
    assert.ok(c.tryAcquireAttackPermit('bf', 7, '1_2', id, 5).granted);
  }
  const inspect = () => c.inspectOccupancy('bf', 7, '1_2', snap);
  assert.equal(inspect().reason, 'local-concurrent-combat');
  c.releaseAttackPermit('bf', 7, '1_2', 'P');
  assert.equal(inspect().waitForTeammate, true);
  snap.roles.P.legionID = 91;
  assert.ok(inspect().blocked && !inspect().waitForTeammate);
});

test('V8：目标未经占领结算直接易主且仍有 HP，重新选择且不向第三方旧点发攻', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile(20, 91), '1_1': tile(1) } });
  seedAtTarget(sim, 'A');
  const r = sim.makeRunner('A', atTarget);
  await runBatch(sim, r);
  assert.deepEqual(attacks(sim).map(c => c.params.buildingId), ['1_1']);
  assert.equal(sim.buildings['1_2'].hP, 20);
  await sim.diagnostic.flush();
});

test('V8：服务器明确拒绝一号的攻击，释放其许可、无未决冻结，另一个角色正常结算', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile(2) }, onSend({ id, cmd }) {
    if (id === 'A' && cmd === 'war_startattackbuilding') {
      throw Object.assign(Error('refused'), { serverRejected: true, code: 3000220 });
    }
  } });
  const runners = ['A', 'B'].map(id => {
    seedAtTarget(sim, id);
    return sim.makeRunner(id, atTarget, { maxRoundsPerTarget: 1 });
  });
  const c = await runBatch(sim, ...runners);
  assert.deepEqual(attacks(sim).map(call => call.id).sort(), ['A', 'B']);
  assert.equal(runners[0].record.state, 'failed');
  assert.equal(runners[0].record.pendingAttack, null);
  assert.equal(runners[1].record.attackHistory.length, 1);
  const target = c.getGroup('bf-sim-1', 7).targets.get('1_2');
  assert.equal(target.inFlightAttacks.size, 0);
  assert.equal(target.pendingVerification.size, 0);
  assert.equal(sim.buildings['1_2'].hP, 1);
  await sim.diagnostic.flush();
});

test('V8：分配后执行连接三次失败，下批恢复第一次抽签且仅发一次行军', async () => {
  const { sim, runners: [r] } = allocationSim(1, ['1_1', '1_2']);
  const connect = r.connect;
  let opens = 0;
  r.connect = (...args) => ++opens === 1 ? connect(...args) : Promise.reject(Error('offline'));
  await runSaltTestBatch([r], sim.controller.signal, { random: seededRandom(2) });
  assert.equal(r.record.initialTargetAssignment.dispatchedAt, null);
  assert.ok(!sim.calls.some(c => c.cmd === 'war_startmarch'));
  const saved = r.record.initialTargetAssignment;
  const next = sim.makeRunner('1', { legionID: 7 }, { maxRoundsPerTarget: 1, enableAcceleration: false });
  await runSaltTestBatch([next], sim.controller.signal, { random() { throw Error('意外重新抽签'); } });
  assert.equal(next.record.initialTargetAssignment.allocationId, saved.allocationId);
  assert.equal(next.record.initialTargetAssignment.buildingId, saved.buildingId);
  assert.ok(next.record.initialTargetAssignment.dispatchedAt != null);
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startmarch').length, 1);
  await sim.diagnostic.flush();
});

test('V8：静态地图 13 只补道路，动态删除的目标和中转均不可复活', async () => {
  const { roadPointList } = await import('../src/utils/legionWar.js');
  const role = { position: { x: 26, y: 22 }, legionID: 7 };
  const buildings = Object.fromEntries(roadPointList.filter(t => t.type !== 9)
    .map(t => [t.id, tile(5, t.id === '26_22' || t.id === '26_25' ? 7 : -1, t.type)]));
  const metadata = { legionWarMap: 13, mapName: 'legionWarMap' };
  const plan = () => saltTestNavigationPlan(role, buildings, [], metadata).candidates;
  const target = plan().find(p => p.buildingId === '29_26');
  assert.equal(target.buildingHops, 2);
  assert.equal(target.routeSource, 'static-roads');
  buildings[target.buildingId] = null;
  assert.ok(!plan().some(p => p.buildingId === target.buildingId));
  delete buildings[target.buildingId];
  assert.ok(!plan().some(p => p.buildingId === target.buildingId));
  buildings[target.buildingId] = tile();
  buildings['26_25'] = null;
  assert.ok(!plan().some(p => p.buildingId === target.buildingId));
});

test('V8：恢复出两个军团的同点旧认领时，最终发攻许可也执行跨军团拦截', () => {
  const c = new SaltTestCoordinator();
  for (const legion of [7, 8]) {
    const id = String(legion);
    const group = c.registerRole({ battlefieldId: 'bf', legionId: legion, roleCodeId: id });
    const view = publicBattlefieldView({ id: 'bf', state: 'started', confId: 1,
      buildingData: { '1_2': tile(3) }, marches: {}, legions: {}, roles: { [id]: { ...atTarget, legionID: legion } } });
    c.updateShared(group, id, { battlefieldId: 'bf', sourceRoleCodeId: id, snapshot: view, order: legion, observedAt: 1 });
    c.claimTarget('bf', legion, '1_2', id);
  }
  assert.equal(c.tryAcquireAttackPermit('bf', 7, '1_2', '7', 3).reason, 'cross-legion-target-conflict');
  c.releaseTarget('bf', 7, '1_2', '7');
  assert.equal(c.tryAcquireAttackPermit('bf', 8, '1_2', '8', 3).granted, true);
});

test('V8：未决首次行军不能用前往其他坐标的行军核销，不产生行军、攻击或加速重发', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile(3) } });
  seedAtTarget(sim, 'A', { state: 'submitting', marchAccepted: false });
  const r = sim.makeRunner('A', { ...atTarget, state: 'march', position: { x: 2, y: 2 } });
  sim.marches[11] = { marchId: 11, roleCodeId: 'A', target: { x: 2, y: 1 }, endTime: sim.now + 100000 };
  await runBatch(sim, r);
  assert.equal(r.record.state, 'attack_unknown');
  assert.equal(r.record.marchAccepted, false);
  assert.deepEqual(sim.calls, []);
  await sim.diagnostic.flush();
});

test('V8：队友先占领时，仍为本人未决攻击等待个人计数；跨批不能用公共归属清除冻结', async () => {
  const gate = Promise.withResolvers();
  let writes = 0;
  const sim = createSimulation({ buildings: { '1_2': tile(2) }, async onSend({ cmd, id, roles, buildings }) {
    if (cmd !== 'war_startattackbuilding') return;
    if (++writes === 2) gate.resolve();
    await gate.promise;
    if (id === 'B') {
      roles.B.aB++;
      buildings['1_2'].belongsLegionId = 7;
      buildings['1_2'].hP = 0;
    }
    return {};
  } });
  const runners = ['A', 'B'].map(id => {
    seedAtTarget(sim, id);
    return sim.makeRunner(id, atTarget, { maxRoundsPerTarget: 1 });
  });
  const c = await runBatch(sim, ...runners);
  assert.equal(runners[0].record.state, 'attack_unknown');
  assert.equal(runners[0].record.pendingAttack.requirePersonalEvidence, true);
  assert.equal(runners[1].record.attackHistory[0].personalHit, true);
  assert.equal(c.getGroup('bf-sim-1', 7).newCaptureCount, 1);
  await runBatch(sim, sim.makeRunner('B', atTarget));
  assert.ok(sim.records.get('bf-sim-1', 'A').pendingAttack);
  sim.roles.A.aB++;
  const resumed = sim.makeRunner('A', atTarget);
  await runBatch(sim, resumed);
  assert.equal(resumed.record.attackHistory.length, 1);
  assert.equal(resumed.record.attackHistory[0].personalHit, true);
  assert.equal(resumed.record.pendingAttack, null);
  assert.equal(writes, 2);
  await sim.diagnostic.flush();
});

for (const arrival of ['占领之后', '冻结期间', '重连时阵亡']) {
  test(`V8 P1：第三号${arrival}，按本人状态收尾，队友未决和占领记账独立`, { timeout: 5000 }, async () => {
    const oldSite = '1_2', nextSite = '1_1';
    const bothSent = Promise.withResolvers(), frozen = Promise.withResolvers();
    const captured = Promise.withResolvers(), letBFinish = Promise.withResolvers();
    let oldWrites = 0;
    const sim = createSimulation({
      buildings: { [oldSite]: tile(2), [nextSite]: tile(1) },
      async onSend({ id, cmd, params, roles, buildings }) {
        if (cmd !== 'war_startattackbuilding' || params.buildingId !== oldSite) return;
        if (++oldWrites === 2) bothSent.resolve();
        await bothSent.promise;
        if (id === 'A') throw Object.assign(Error('attack timeout'), { uncertain: true });
        assert.equal(id, 'B');
        await frozen.promise;
        if (arrival !== '占领之后') await letBFinish.promise;
        roles.B.aB++;
        Object.assign(buildings[oldSite], { hP: 0, belongsLegionId: 7, seizeTime: 101 });
        return {};
      },
    });
    const log = sim.diagnostic.record.bind(sim.diagnostic);
    sim.diagnostic.record = (name, detail) => {
      log(name, detail);
      if (name === 'occupation.attack.freeze' && detail.roleCodeId === 'A') frozen.resolve();
      if (name === 'occupation.capture.confirmed' && detail.buildingId === oldSite) captured.resolve();
    };
    const runners = ['A', 'B', 'C'].map(id => {
      seedAtTarget(sim, id);
      const runner = sim.makeRunner(id, atTarget, {
        maxTargets: id === 'C' ? 2 : 1, maxRoundsPerTarget: 1, enableAcceleration: false,
      });
      if (id === 'C') {
        let opens = 0;
        const connect = runner.connect;
        runner.connect = async (...args) => {
          const executionEntry = ++opens === 2;
          if (executionEntry) await (arrival === '占领之后' ? captured.promise : frozen.promise);
          if (opens === 3 && arrival === '重连时阵亡') Object.assign(sim.roles.C, { state: 'over', d: 1 });
          const session = await connect(...args);
          if (executionEntry) {
            const close = session.close;
            session.close = () => { close(); letBFinish.resolve(); };
          }
          return session;
        };
      }
      return runner;
    });

    const coordinator = await runSaltTestBatch(runners, sim.controller.signal, { diagnostic: sim.diagnostic });
    const [a, b, c] = runners.map(r => r.record);
    const dead = arrival === '重连时阵亡';
    const expectedWrites = [['A', oldSite], ['B', oldSite]];
    if (!dead) expectedWrites.push(['C', nextSite]);
    assert.deepEqual(attacks(sim).map(({ id, params }) => [id, params.buildingId]).sort(), expectedWrites);
    assert.equal(a.state, 'attack_unknown');
    assert.equal(a.pendingAttack.targetId, oldSite);
    assert.equal(a.attackHistory.length, 0);
    assert.equal(b.attackHistory.length, 1);
    assert.equal(c.state, dead ? 'dead' : 'occupied');
    assert.equal(c.pendingAttack, null);
    assert.deepEqual(c.attackHistory.map(hit => hit.targetId), dead ? [] : [nextSite]);
    assert.deepEqual((c.occupiedTargets ?? []).map(t => t.buildingId), dead ? [] : [nextSite]);
    const group = coordinator.getGroup('bf-sim-1', 7);
    assert.deepEqual([...group.pendingVerificationTargets.get(oldSite).keys()], ['A']);
    assert.equal(group.newCaptureCount, dead ? 1 : 2);
    assert.equal(group.inFlightAttacks.size, 0);
    assert.equal(group.turns.size, 0);
    const { events } = await sim.diagnostic.snapshot();
    const observations = events.filter(e => e.event === 'occupation.teammate.capture.observed'
      && e.buildingId === oldSite && e.roleCodeId === 'C');
    assert.deepEqual(observations.map(e => e.pendingOwners), dead ? [] : [1]);
    await sim.diagnostic.flush();
  });
}

test('V8 P1：重载后凭本团当前归属放行无未决队友，旧占领只记一次', async () => {
  const sim = createSimulation({ buildings: { '1_2': { ...tile(0, 7), seizeTime: 101 }, '1_1': tile(1) } });
  const pending = { settlementVersion: 8, requirePersonalEvidence: true, targetId: '1_2',
    round: 1, hpBefore: 2, aBBefore: 0, dBefore: 0, previousOwner: -1, requestAt: 90000 };
  seedAtTarget(sim, 'A', { state: 'attack_unknown', pendingAttack: pending });
  seedAtTarget(sim, 'B', { state: 'occupied', target: null, marchIntentAt: null, marchAccepted: false,
    occupiedTargets: [{ buildingId: '1_2', roleCodeId: 'B', seizeTime: 101 }] });
  seedAtTarget(sim, 'C', { state: 'attack_unknown' });
  const c = sim.makeRunner('C', atTarget, { maxTargets: 2, enableAcceleration: false });
  const coordinator = await runBatch(sim, c);
  assert.deepEqual(attacks(sim).map(x => [x.id, x.params.buildingId]), [['C', '1_1']]);
  assert.deepEqual(sim.records.get('bf-sim-1', 'A').pendingAttack, pending);
  assert.deepEqual(c.record.occupiedTargets.map(t => t.buildingId), ['1_1']);
  const group = coordinator.getGroup('bf-sim-1', 7);
  assert.equal(group.newCaptureCount, 1);
  assert.equal(group.occupiedTargets.filter(t => t.buildingId === '1_2').length, 1);
  assert.ok(group.pendingVerificationTargets.get('1_2').has('A'));
  await sim.diagnostic.flush();
});

function versionedMapFixture(field = 'bf', legion = 7) {
  const c = new SaltTestCoordinator();
  const g = c.registerRole({ battlefieldId: field, legionId: legion, roleCodeId: 'A' });
  c.registerRole({ battlefieldId: field, legionId: legion, roleCodeId: 'B' });
  function frame(order, version, buildings, actor = 'A') {
    const bf = { id: field, confId: 1, state: 'started', marches: {}, legions: { [legion]: { strongholdId: '2_2' } },
      buildingData: { '2_2': tile(20, legion, 4), ...buildings },
      roles: { A: { ...atTarget, legionID: legion }, B: { ...atTarget, legionID: legion } } };
    if (version !== undefined) bf.version = version;
    return { battlefieldId: field, sourceRoleCodeId: actor, observedAt: order * 1000, order,
      revision: order, snapshot: publicBattlefieldView(bf) };
  }
  const publish = (order, version, buildings, actor) => {
    const observation = frame(order, version, buildings, actor);
    return c.updateShared(g, observation.sourceRoleCodeId, observation);
  };
  return { c, g, frame, publish };
}

test('V8 P1：缺版本帧不能填回删除的据点，仍能更新其他点，旧版本整帧被拒', () => {
  const { c, g, publish, frame } = versionedMapFixture();
  assert.ok(publish(1, 19, { '1_2': tile(4), '1_1': tile(5) }));
  c.claimTarget('bf', 7, '1_2', 'A');
  assert.ok(publish(2, 21, { '1_2': null, '1_1': tile(4) }, 'B'));
  const bad = frame(3, undefined, { '1_2': tile(3, 7), '1_1': tile(2) });
  assert.ok(c.updateShared(g, 'A', bad));
  assert.equal(bad.snapshot.buildingData['1_2'].hP, 3);
  assert.equal(g.sharedBattlefield.buildingData['1_2'], null);
  assert.equal(g.sharedBattlefield.confirmedOccupied.has('1_2'), false);
  assert.equal(g.sharedBattlefield.buildingData['1_1'].hP, 2);
  assert.equal(c.tryAcquireAttackPermit('bf', 7, '1_2', 'A', 3).granted, false);
  const accepted = g.sharedBattlefield;
  assert.equal(publish(4, 20, { '1_2': tile(3), '1_1': tile(8) }, 'B'), false);
  assert.equal(g.sharedBattlefield, accepted);
  assert.ok(publish(5, 21, { '1_2': tile(3) }));
  assert.equal(g.sharedBattlefield.buildingData['1_2'], null);
  assert.equal(publish(4, 999, { '1_2': tile(8) }), false);
  assert.ok(publish(6, 22, { '1_2': tile(1) }, 'B'));
  assert.equal(c.tryAcquireAttackPermit('bf', 7, '1_2', 'A', 3).effectiveHp, 1);
  c.claimTarget('bf', 7, '1_2', 'B');
  assert.equal(c.tryAcquireAttackPermit('bf', 7, '1_2', 'B', 3).granted, false);
});

test('V8 P1：全程无版本时保留完整图的省略删除；首次数字版本建基线，再次递增才能重建', () => {
  const { g, publish } = versionedMapFixture();
  publish(1, undefined, { '1_2': tile(4) });
  publish(2, undefined, {});
  for (const [order, version] of [[3, undefined], [4, null], [5, '8'], [6, 0], [7, 0]]) {
    assert.ok(publish(order, version, { '1_2': tile(4), '1_1': tile(order) }));
    assert.equal(g.sharedBattlefield.buildingData['1_2'], null);
    assert.equal(g.sharedBattlefield.buildingData['1_1'].hP, order);
  }
  assert.ok(publish(8, 1, { '1_2': tile(2) }));
  assert.equal(g.sharedBattlefield.buildingData['1_2'].hP, 2);
});

test('V8 P1：未参加本批的账号核验占领时，私有旧图不能把已删除据点写回军团占领记录', () => {
  const { c, g, publish, frame } = versionedMapFixture();
  const records = createSaltTestRecordStore(memoryStorage(), { disableIndexedDb: true });
  records.save({ battlefieldId: 'bf', legionId: 7, roleCodeId: 'X', tokenId: 'X',
    state: 'occupation_pending', capturePending: { buildingId: '1_2', previousOwner: -1 }, occupiedTargets: [] });
  c.restoreBattlefield('bf', records);
  publish(1, 21, { '1_2': null });
  const stale = frame(2, undefined, { '1_2': tile(0, 7) });
  c.updateShared(g, 'A', stale);
  c.reconcileAbsentRoles({ battlefieldId: 'bf', snapshot: stale.snapshot }, 7, records, 100);
  assert.equal(records.get('bf', 'X').state, 'occupation_pending');
  assert.equal(g.newCaptureCount, 0);
  assert.equal(g.sharedBattlefield.confirmedOccupied.has('1_2'), false);
});

test('V8 P1：冻结期间可取消等待；其他在途结束仍未确认占领时保持禁攻', async () => {
  const { c, g, take, release } = permitFixture(4);
  assert.ok(take(1, 2).granted && take(2, 2).granted);
  c.markTargetVerificationPending('bf', 7, 'A', { roleCodeId: '1', round: 1 });
  release(1);
  const stop = new AbortController(), keep = new AbortController();
  const cancelled = c.waitForTurn(g, 'A', '3', stop.signal);
  const waiting = c.waitForTurn(g, 'A', '4', keep.signal);
  assert.equal(c.isTargetStoppedForGroup('bf', 7, 'A', '1'), 'verification_pending');
  assert.equal(c.isTargetStoppedForGroup('bf', 7, 'A', '2'), 'verification_pending');
  assert.equal(c.isTargetStoppedForGroup('bf', 7, 'A', '4'), 'settling');
  stop.abort();
  await assert.rejects(cancelled, /已停止/);
  assert.deepEqual([...g.turns.get('A').keys()], ['4']);
  release(2);
  await waiting;
  assert.equal(c.isTargetStoppedForGroup('bf', 7, 'A', '4'), 'verification_pending');
  assert.equal(take(4, 2).reason, 'target-verification-pending');
  c.leaveTurn(g, 'A', '4');
  assert.equal(g.turns.size, 0);
  assert.deepEqual([...g.pendingVerificationTargets.get('A').keys()], ['1']);
});

test('V8 P1：旧私图的己方归属不能核销本人攻击，删除标记下仍可凭本人计数独立结算', async () => {
  const { c, publish, frame } = versionedMapFixture();
  publish(1, 21, { '1_2': null });
  const stale = frame(2, undefined, { '1_2': tile(0, 7) });
  c.updateShared(c.getGroup('bf', 7), 'A', stale);
  const sim = createSimulation();
  const runner = sim.makeRunner('A', atTarget, { coordinator: c });
  runner.record = { legionId: 7 };
  const personal = { ...atTarget, aB: 0, d: 0 };
  runner.fresh = async () => personal;
  const session = { battlefieldId: 'bf', snapshot: stale.snapshot };
  const read = () => runner.waitForAttackSettlement(session,
    '1_2', 2, { aB: 0, d: 0 }, { settlementVersion: 8, requirePersonalEvidence: false });
  assert.equal((await read()).proof.resolved, false);
  personal.aB++;
  const { proof, bAfter } = await read();
  assert.deepEqual(proof, { hit: true, death: false, captured: false, resolved: true });
  assert.equal(bAfter.exists, false);
  runner.record = { battlefieldId: 'bf', legionId: 7, roleCodeId: 'A', tokenId: 'A',
    frozenTarget: { buildingId: '1_2', reason: 'consecutive-zero-hp-delta' } };
  assert.deepEqual(await runner.prepareAndMarch(session), { done: true, reason: 'blocked' });
  assert.equal(runner.record.capturePending ?? null, null);
  const diagnostic = await sim.diagnostic.snapshot();
  assert.equal(diagnostic.diagnosticVersion, 'SALT_TEST_V8_20261207');
  assert.equal(diagnostic.patchVersion, 'SALT_TEST_V8_20261219_P4');
  assert.equal(diagnostic.sourceBaseline, '19e4dd58ca19556b3efc35ff280456853ac523d4');
  await sim.diagnostic.flush();
});

// V8 P2. All roles start at a synthetic neutral tile. Time advances on the next
// timer, not by adding each concurrent reader's delay to every other reader.
async function simulateSaltRotation({
  players = 15, capacity = 3, hp = 30, settleMs = 5000, staggerMs = 0, stopOnYield = false,
  afterHandoff, maxTargets = 1, extraHp = [], branches = false, slowFirst = false, connectMs = 600,
  startTime, marchDurationMs,
} = {}) {
  const timers = [], rows = {}, releases = [], yields = [];
  const b = tile(hp), slots = createConnectionSlots();
  const queue = createSaltTestSlotQueue(slots, () => capacity, id => slots.release(id), () => sim.now);
  const later = (ms, fn) => timers.push({ at: sim.now + ms, fn });
  const pause = ms => new Promise(resolve => later(ms, resolve));
  let peak = 0;
  const buildings = { '1_2': b };
  if (branches) Object.assign(buildings, { '0_6': tile(30), '2_6': tile(30) });
  extraHp.forEach((n, i) => { buildings[`1_${i + 3}`] = tile(n); });
  const sim = createSimulation({ buildings, startTime, marchDurationMs, onSend({ cmd, id, roles, params }) {
    if (cmd !== 'war_startattackbuilding') return undefined;
    const b = buildings[params.buildingId];
    assert.equal(roles[id].state, 'idle');
    assert.ok(b.hP > 0);
    roles[id].state = 'combat';
    later(slowFirst && id === '1' ? 18500 : settleMs, () => {
      assert.ok(b.hP > 0);
      roles[id].state = 'idle';
      roles[id].aB++;
      if (--b.hP === 0) {
        b.belongsLegionId = 7;
        b.seizeTime = Math.floor(sim.now / 1000);
      }
    });
    return {};
  } });
  const runners = Array.from({ length: players }, (_, i) => {
    const id = String(i + 1);
    for (const site of Object.values(buildings)) site.memberV2[id] = 100000;
    seedAtTarget(sim, id);
    const r = sim.makeRunner(id, atTarget, { sleep: pause, maxTargets, slotQueue: queue,
      onUpdate: row => { rows[id] = row; } });
    const open = r.connect;
    let count = 0;
    r.connect = async (...args) => {
      if (++count === 2 && staggerMs) await pause(i * staggerMs);
      await queue.acquire(id, sim.controller.signal, args[3]);
      peak = Math.max(peak, slots.active);
      await pause(connectMs);
      if (count > 2) afterHandoff?.(sim, id);
      const session = await open(...args);
      const refresh = session.refresh;
      session.refresh = async () => { await pause(56); return refresh(); };
      session.close = () => {
        assert.ok(slots.has(id));
        releases.push(id);
        queue.release(id);
      };
      return session;
    };
    const trace = r.diagnostic;
    r.diagnostic = { record(name, detail) {
      trace.record(name, detail);
      if (name !== 'account.slot.yield') return;
      const saved = sim.records.get('bf-sim-1', id);
      const group = r.coordinator.getGroup('bf-sim-1', 7);
      yields.push({ id, reason: detail.reason, pending: Boolean(saved.pendingAttack || saved.capturePending),
        leased: [...group.inFlightAttacks.values()].some(set => set.has(id)), savedAt: saved.lastAttackSettledAt });
      if (stopOnYield) sim.controller.abort();
    } };
    return r;
  });
  let done = false;
  const work = runSaltTestBatch(runners, sim.controller.signal, { diagnostic: sim.diagnostic, random: seededRandom(42) })
    .finally(() => { done = true; });
  for (let i = 0; !done; i++) {
    await new Promise(resolve => setImmediate(resolve));
    if (done) break;
    assert.ok(i < 30000 && timers.length, '连接交接不应停滞或无限循环');
    timers.sort((a, b) => a.at - b.at);
    const event = timers.shift();
    sim.now = event.at;
    event.fn();
  }
  const coordinator = await work;
  const group = coordinator.getGroup('bf-sim-1', 7);
  assert.equal(slots.active, 0);
  assert.equal(group.turns.size, 0);
  assert.equal(group.inFlightAttacks.size, 0);
  assert.ok(peak <= capacity);
  const log = (await sim.diagnostic.snapshot()).events;
  await sim.diagnostic.flush();
  const amounts = runners.map(r => sim.roles[r.tokenId].aB);
  return { sim, rows, runners, amounts, yields, releases, log, group, peak, queue };
}

for (const settleMs of [5000, 6100]) {
  test(`V8 P2：15 号 3 槽，${settleMs}ms 结算，单点 30 HP 全员轮换，保留默认 120 轮上限`, async () => {
    const { sim, rows, amounts, yields, log, group, peak, queue } = await simulateSaltRotation({ settleMs });
    assert.deepEqual(amounts, Array(15).fill(2));
    assert.equal(peak, 3);
    assert.equal(queue.waiting, 0);
    assert.equal(group.attackCount, 30);
    assert.equal(group.newCaptureCount, 1);
    assert.equal(attacks(sim).length, 30);
    assert.ok(yields.length >= 12 && yields.every(y => !y.pending && !y.leased && y.savedAt > 0));
    assert.equal(log.filter(e => e.event === 'occupation.attack.settled' && e.personalHit).length, 30);
    if (settleMs > 6000) assert.ok(!log.some(e => e.event === 'occupation.attack.cooldown'));
    for (const row of Object.values(rows)) {
      assert.equal(row.batchHitCount, 2);
      assert.equal(row.batchRequestCount, 2);
      assert.equal(row.batchHandledCount, 1);
      assert.equal(saltTestResult(row).status, 'completed');
      const times = attacks(sim).filter(x => x.id === row.tokenId).map(x => x.at);
      assert.ok(times[1] - times[0] >= 6000);
    }
  });
}

test('V8 P2：80 HP 错峰到达时等待者也有个人结算，不因重新开连接而重复行军', async () => {
  const { amounts, sim, log } = await simulateSaltRotation({ hp: 80, staggerMs: 750 });
  assert.ok(amounts.every(n => n > 0), amounts.join(','));
  assert.equal(attacks(sim).length, 80);
  assert.equal(sim.calls.length, 80);
  assert.equal(log.filter(e => e.event === 'occupation.attack.settled' && e.personalHit).length, 80);
});

test('V8 P2：只有 1 或 2 HP 时不抢占预留，旁观账号显示零攻击警告', async () => {
  for (const hp of [1, 2]) {
    const { sim, rows, amounts, group } = await simulateSaltRotation({ hp });
    assert.equal(attacks(sim).length, hp);
    assert.equal(amounts.filter(n => n > 0).length, hp);
    assert.equal(group.newCaptureCount, 1);
    const results = Object.values(rows).map(saltTestResult);
    assert.equal(results.filter(r => r.status === 'completed').length, hp);
    const missed = results.filter(r => r.status === 'warning');
    assert.equal(missed.length, 15 - hp);
    assert.ok(missed.every(r => r.exceptions.some(m => m.includes('零攻击')) && !r.verificationRequired));
  }
});

test('V8 P2：等待连接优先核销未决、再让久等和到点零命中者执行，同级先进先出', async () => {
  const slots = createConnectionSlots(), signal = new AbortController().signal;
  let clock = 0;
  const q = createSaltTestSlotQueue(slots, () => 1, id => slots.release(id), () => clock);
  const order = [];
  const take = (id, priority) => q.acquire(id, signal, priority).then(() => { order.push(id); q.release(id); });
  await q.acquire('busy', signal);
  const old = take('old', { hits: 40 });
  clock = 12001;
  const waits = [old, take('many', { hits: 7 }), take('same', { hits: 2, targetHits: 2 }),
    take('few', { hits: 2, targetHits: 1 }), take('first', { arrival: true }), take('second', { arrival: true }),
    take('recover', { pending: true, hits: 9 })];
  assert.equal(q.waiting, waits.length);
  q.release('busy');
  await Promise.all(waits);
  assert.deepEqual(order, ['recover', 'old', 'first', 'second', 'few', 'same', 'many']);
  assert.equal(q.waiting, 0);
  assert.equal(slots.active, 0);
});

test('V8 P2：停止发生在交接后，已结算进度保留，队列清空且无人补发', async () => {
  const { sim, queue, rows, yields } = await simulateSaltRotation({ players: 5, capacity: 1, stopOnYield: true });
  assert.equal(yields.length, 1);
  assert.equal(queue.waiting, 0);
  assert.equal(attacks(sim).length, 1);
  assert.equal(rows[1].batchHitCount, 1);
  assert.equal(rows[1].state, 'stopped');
  assert.ok(!sim.records.get('bf-sim-1', '1').pendingAttack);
});

test('V8 P2：轮换重连时本人已死亡，独立核验后不再出手', async () => {
  const { rows, sim } = await simulateSaltRotation({ players: 2, capacity: 1, hp: 5, afterHandoff(s, id) {
    if (id === '1') Object.assign(s.roles[id], { d: 1, state: 'over' });
  } });
  assert.equal(rows[1].state, 'dead');
  assert.equal(saltTestResult(rows[1]).status, 'partial');
  assert.equal(attacks(sim).filter(x => x.id === '1').length, 1);
  assert.equal(rows[2].batchHitCount, 4);
});

test('V8 P2：没有等待者时保留短冷却连接，个人命中独立于持久历史截断', async () => {
  const { rows, releases, sim } = await simulateSaltRotation({ players: 1, capacity: 1, hp: 55 });
  assert.equal(releases.length, 2); // discovery and execution
  assert.equal(rows[1].batchYieldCount, 0);
  assert.equal(rows[1].batchHitCount, 55);
  const persisted = sim.records.get('bf-sim-1', '1');
  assert.equal(persisted.attackHistory.length, 50);
  assert.equal(persisted.batchHitCount, undefined);
});

test('V8 P2：跨批只核销旧未决和历史命中，归属确认不能冒充本批新攻击', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile(0, 7) } });
  seedAtTarget(sim, 'A', { attackRound: 28, attackHistory: [{ personalHit: true }], state: 'attack_unknown',
    pendingAttack: { round: 28, targetId: '1_2', settlementVersion: 8, hpBefore: 1, aBBefore: 27,
      dBefore: 0, requestAt: sim.now - 7000 } });
  const a = sim.makeRunner('A', { ...atTarget, aB: 28 });
  await runBatch(sim, a);
  const row = a.reportRow();
  assert.equal(row.batchHitCount, 0);
  assert.equal(row.batchRequestCount, 0);
  assert.equal(row.batchRecoveredHits, 1);
  assert.equal(row.batchObserveOnlyCount, 0);
  assert.equal(attacks(sim).length, 0);
  assert.equal(saltTestResult(row).status, 'warning');
  assert.match(saltTestResult(row).exceptions[0], /旧攻击/);
  assert.equal(saltTestResult({ ...row, batchFinished: false }).status, 'running');
  assert.equal(saltTestResult({ ...row, batchRecoveredHits: 0, batchRequestCount: 1 }).status, 'warning');
  assert.equal(saltTestResult({ ...row, state: 'attack_unknown' }).verificationRequired, true);
});

test('V8 P2：按目标上限结束，纯观察也计入处理数，后续选点前向等待者交接', async () => {
  const { rows, yields, sim, group } = await simulateSaltRotation({ players: 6, capacity: 2,
    hp: 3, maxTargets: 5, extraHp: [3, 3, 3, 3, 3] });
  assert.ok(yields.some(y => y.reason === 'next-target'));
  assert.equal(group.newCaptureCount, 5);
  assert.equal(attacks(sim).length, 15);
  assert.equal(sim.buildings['1_7'].hP, 3);
  assert.ok(Object.values(rows).every(row => row.batchHandledCount === 5 && row.batchHitCount > 0));
  for (const id of Object.keys(rows)) {
    assert.equal(sim.calls.filter(c => c.id === id && c.cmd === 'war_startmarch').length, 4);
  }
});

test('V8 P2：模拟 15 号 3 槽五轮，前四轮同点、第五轮 5/5/5，按人核验 280 次命中', async () => {
  // Only HP totals and roster size mirror the field log. Positions, timing
  // and server responses are synthetic. Everyone starts at the first tile.
  const { sim, rows, amounts, group, log, releases } = await simulateSaltRotation({
    // 前版样例行军 100 秒，一次加速后 60 秒复查。在后段用 120 秒行军保持相同交接节奏。
    startTime: Date.parse('2026-12-19T20:10:00+08:00'), marchDurationMs: 120000,
    extraHp: [80, 30, 50, 30], branches: true, maxTargets: 5, staggerMs: 750,
  });
  assert.equal(attacks(sim).length, 280);
  assert.ok(log.some(e => e.event === 'account.slot.reused'));
  assert.ok(releases.length < 429); // P2 used 429 simulated sessions with this fixture.
  assert.equal(group.attackCount, 280);
  assert.equal(group.newCaptureCount, 7);
  assert.ok(amounts.every(n => n > 0), amounts.join(','));
  assert.ok(Math.max(...amounts) - Math.min(...amounts) <= 1, amounts.join(','));
  const counts = {};
  for (const m of sim.calls.filter(c => c.cmd === 'war_startmarch')) {
    const { x, y } = m.params.target;
    const point = `${x}_${y}`;
    counts[point] = (counts[point] || 0) + 1;
  }
  assert.deepEqual(counts, { '1_3': 15, '1_4': 15, '1_5': 15, '1_6': 5, '0_6': 5, '2_6': 5 });
  for (const row of Object.values(rows)) {
    assert.equal(row.batchHandledCount, 5);
    assert.equal(row.batchHitCount, sim.roles[row.tokenId].aB);
    assert.equal(row.batchRequestCount, row.batchHitCount);
    assert.equal(saltTestResult(row).status, 'completed');
    const own = attacks(sim).filter(c => c.id === row.tokenId);
    for (let i = 1; i < own.length; i++) assert.ok(own[i].at - own[i - 1].at >= ATTACK_INTERVAL_MS);
  }
  assert.equal(log.filter(e => e.event === 'account.batch.finished').length, 15);
});

test('V8 P2：其他角色已入队时，未决、占领待确认和冻结都禁止主动交接', () => {
  const sim = createSimulation();
  const r = sim.makeRunner('A', atTarget, { slotQueue: { waiting: 1 } });
  let closed = false;
  for (const key of ['pendingAttack', 'pendingAcceleration', 'capturePending', 'frozenTarget']) {
    r.record = { state: 'ready', [key]: { round: 1 } };
    assert.equal(r.yieldSlot({ current: { close() { closed = true; } } }, '1_2', 'settled'), false);
    assert.equal(closed, false);
  }
});

test('V8 P2：轮换后位置变动时暂停，既不异地续攻也不补发行军', async () => {
  const { rows, sim } = await simulateSaltRotation({ players: 2, capacity: 1, hp: 5, afterHandoff(s, id) {
    if (id === '1') s.roles[id].position = { x: 4, y: 4 };
  } });
  assert.equal(rows[1].state, 'idle_pending');
  assert.equal(saltTestResult(rows[1]).status, 'partial');
  assert.equal(sim.calls.filter(x => x.id === '1').length, 1);
  assert.equal(rows[2].batchHitCount, 4);
});

test('V8 P2：轮换后军团身份改变时停止本号，轮换前的命中仍单独记录', async () => {
  const { rows, sim } = await simulateSaltRotation({ players: 2, capacity: 1, hp: 5, afterHandoff(s, id) {
    if (id === '1') s.roles[id].legionID = 98;
  } });
  assert.equal(rows[1].state, 'failed');
  assert.match(rows[1].error, /军团身份/);
  assert.equal(rows[1].batchHitCount, 1);
  assert.equal(saltTestResult(rows[1]).status, 'partial');
  assert.equal(sim.calls.filter(x => x.id === '1').length, 1);
});

for (const endRound of [1, 2]) {
  test(`V8 P3：第 ${endRound} 笔收到回执后战场结束，未决和核验提示都保留`, async () => {
    let active, rounds = 0;
    const sim = createSimulation({ buildings: { '1_2': tile(5) }, onSend({ cmd }) {
      if (cmd === 'war_startattackbuilding' && ++rounds === endRound) {
        active.snapshot.state = 'ended';
        return {};
      }
    } });
    seedAtTarget(sim, 'A');
    const a = sim.makeRunner('A', atTarget), open = a.connect;
    a.connect = async (...args) => { active = await open(...args); return active; };
    await runBatch(sim, a);
    const row = a.reportRow(), result = saltTestResult(row);
    assert.equal(row.state, 'ended');
    assert.equal(attacks(sim).length, endRound);
    assert.equal(row.batchHitCount, endRound - 1);
    assert.equal(sim.records.get('bf-sim-1', 'A').pendingAttack.round, endRound);
    assert.equal(result.verificationRequired, true);
    assert.match(result.verificationDetails.join(' '), /攻击/);
    assert.equal(result.status, endRound === 1 ? 'warning' : 'partial');
    assert.match(saltTestRowLabel(row), /结束.*核验/);
    await sim.diagnostic.flush();
  });
}

test('V8 P3：占领待确认被结束或停止覆盖，仍须核验。无未决按原终态汇总', () => {
  for (const state of ['ended', 'stopped', 'failed']) {
    const row = { state, capturePending: { buildingId: '1_2' }, batchHitCount: 1, batchFinished: true };
    const result = saltTestResult(row);
    assert.equal(result.verificationRequired, true);
    assert.match(result.verificationDetails.join(' '), /占领/);
    assert.equal(result.status, state === 'stopped' ? 'stopped' : 'partial');
  }
  assert.equal(saltTestResult({ state: 'ended', batchHitCount: 1 }).status, 'completed');
  assert.equal(saltTestResult({ state: 'ended', batchHitCount: 0 }).status, 'skipped');
  assert.equal(saltTestResult({ state: 'attacking', pendingAttack: {}, batchFinished: false }).status, 'running');
});

test('V8 P3：同点一人延迟 18.5 秒，仅原发起人持有未决，队友停在冻结点', async () => {
  const { rows, sim, group, log } = await simulateSaltRotation({ slowFirst: true });
  const others = Object.values(rows).filter(r => r.tokenId !== '1');
  assert.ok(rows[1].pendingAttack);
  assert.equal(rows[1].state, 'attack_unknown');
  assert.equal(group.pendingVerificationTargets.get('1_2').size, 1);
  assert.ok(others.every(r => !r.pendingAttack && r.state === 'teammate_frozen'));
  assert.ok(others.every(r => !saltTestResult(r).verificationRequired));
  assert.equal(log.filter(e => e.event === 'occupation.attack.unknown').length, 1);
  assert.equal(attacks(sim).filter(x => x.id === '1').length, 1);
  const freeze = log.find(e => e.event === 'occupation.attack.freeze');
  assert.ok(freeze && !log.some(e => e.index > freeze.index && e.event === 'occupation.attack.accepted'));
});

test('V8 P3：进场前明确的断网三次只隔离故障号，其余 14 号登记完备才行军', async () => {
  const { sim, runners } = allocationSim(15, ['1_1', '1_2', '2_1']);
  const lost = runners[5];
  const rows = [];
  lost.onUpdate = r => rows.push(r);
  lost.connect = async () => { throw Object.assign(Error('transport failed before entry'), { entryUnavailable: true }); };
  await runSaltTestBatch(runners, sim.controller.signal, { diagnostic: sim.diagnostic, random: seededRandom(23) });
  const log = (await sim.diagnostic.snapshot()).events;
  assert.equal(lost.entryFailures, 3);
  assert.equal(rows.at(-1).state, 'failed');
  assert.equal(sim.calls.filter(c => c.id === lost.tokenId).length, 0);
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startmarch').length, 14);
  assert.equal(log.filter(e => e.event === 'allocation.discovery.isolated').length, 1);
  assert.ok(log.filter(e => e.event === 'allocation.assignment').at(-1).index < log.find(e => e.event === 'march.intent.saved').index);
  await sim.diagnostic.flush();
});

test('V8 P3：首次登记混合故障含身份不明时不得隔离放行', async () => {
  const { sim, runners } = allocationSim(4, ['1_1', '1_2']);
  let calls = 0;
  runners[2].connect = async () => { throw Object.assign(Error('unknown response'), { entryUnavailable: ++calls !== 1 }); };
  await runBatch(sim, ...runners);
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startmarch').length, 0);
  assert.equal(runners[0].record.state, 'idle_pending');
});

test('V8 P3：五个 3 HP 据点，错峰 5 秒，已命中的号为同点零命中队友让出机会', async () => {
  const { rows, sim, log, amounts } = await simulateSaltRotation({
    hp: 3, extraHp: [3, 3, 3, 3, 3], maxTargets: 5, staggerMs: 5000,
  });
  assert.equal(attacks(sim).length, 15);
  assert.deepEqual(amounts, Array(15).fill(1));
  assert.ok(log.some(e => e.event === 'occupation.firstHit.yield'));
  assert.equal(sim.buildings['1_7'].hP, 3);
  for (const row of Object.values(rows)) {
    assert.ok(row.batchHandledCount <= 5);
    assert.equal(row.batchHitTargetCount, new Set(attacks(sim).filter(c => c.id === row.tokenId).map(c => c.params.buildingId)).size);
    assert.equal(row.batchHitTargetCount + row.batchObserveOnlyCount, row.batchHandledCount);
    if (!row.batchRequestCount) assert.equal(saltTestResult(row).status, 'warning');
  }
});

for (const maxTargets of [1, 2]) {
  test(`V8 P3：本人未决留在原点，无未决的队友按 ${maxTargets} 点上限决定能否改选`, async () => {
    const sim = createSimulation({ buildings: { '1_2': tile(6), '1_1': tile(1) } });
    seedAtTarget(sim, 'A', { state: 'attack_unknown', pendingAttack: {
      targetId: '1_2', settlementVersion: 8, aBBefore: 0, dBefore: 0, hpBefore: 6, round: 1, requestAt: sim.now,
    } });
    seedAtTarget(sim, 'B');
    const a = sim.makeRunner('A', atTarget, { maxTargets });
    const b = sim.makeRunner('B', atTarget, { maxTargets });
    const coordinator = await runBatch(sim, a, b);
    const group = coordinator.getGroup('bf-sim-1', 7);
    assert.deepEqual([...group.pendingVerificationTargets.get('1_2').keys()], ['A']);
    assert.equal(sim.records.get('bf-sim-1', 'A').pendingAttack.targetId, '1_2');
    assert.equal(sim.buildings['1_2'].hP, 6);
    assert.ok(!b.record.pendingAttack);
    assert.equal(b.record.state, maxTargets === 1 ? 'teammate_frozen' : 'occupied');
    if (maxTargets === 1) assert.equal(sim.records.get('bf-sim-1', 'B').state, 'teammate_pending');
    assert.equal(sim.calls.filter(c => c.cmd === 'war_startmarch').length, maxTargets - 1);
    assert.deepEqual(attacks(sim).map(c => [c.id, c.params.buildingId]), maxTargets === 1 ? [] : [['B', '1_1']]);
    if (maxTargets === 2) {
      assert.equal(b.reportRow().batchHandledCount, 2);
      assert.equal(b.reportRow().batchObserveOnlyCount, 0);
      assert.equal(b.reportRow().batchHitTargetCount, 1);
    }
    await sim.diagnostic.flush();
  });
}

test('V8 P3：冻结点有候选也不能带着本人的加速未决改走', async () => {
  const sim = createSimulation({ buildings: { '1_2': tile(4), '1_1': tile(1) } });
  seedAtTarget(sim, 'A', { state: 'attack_unknown', pendingAttack: {
    targetId: '1_2', settlementVersion: 8, aBBefore: 0, dBefore: 0, hpBefore: 4, round: 1, requestAt: sim.now,
  } });
  seedAtTarget(sim, 'B', { pendingAcceleration: { requestAt: sim.now } });
  const b = sim.makeRunner('B', atTarget, { maxTargets: 2 });
  await runBatch(sim, b);
  assert.ok(sim.records.get('bf-sim-1', 'B').pendingAcceleration);
  assert.equal(saltTestResult(b.reportRow()).verificationRequired, true);
  assert.equal(sim.calls.length, 0);
  await sim.diagnostic.flush();
});

test('V8 P3：复用不会超过一轮，不延误零命中、恢复或久等的排队者', async () => {
  const slots = createConnectionSlots(), signal = new AbortController().signal;
  let clock = 0;
  const q = createSaltTestSlotQueue(slots, () => 1, id => slots.release(id), () => clock);
  await q.acquire('busy', signal);
  const take = (id, p) => q.acquire(id, signal, p).then(() => q.release(id));
  const waiting = [take('other', { hits: 2 })];
  assert.ok(q.canReuse(2, false));
  assert.ok(!q.canReuse(3, false));
  const sim = createSimulation();
  const actor = sim.makeRunner('A', atTarget, { slotQueue: q });
  actor.record = { state: 'ready' };
  actor.batch.batchHitCount = 2;
  const ref = { current: { close() {} } };
  assert.ok(!actor.yieldSlot(ref, '1_2', 'settled'));
  assert.ok(actor.yieldSlot(ref, '1_2', 'settled'));
  clock = 12000;
  assert.ok(!q.canReuse(2, true));
  q.release('busy');
  await Promise.all(waiting);
  for (const p of [{ hits: 0 }, { hits: 9, pending: true }]) {
    await q.acquire('busy', signal);
    const task = take('other', p);
    assert.ok(!q.canReuse(2, true));
    q.release('busy');
    await task;
  }
  await sim.diagnostic.flush();
});

test('V8 P3：每人每点最多为零命中队友让位一次，错过同点不冒充个人命中', async () => {
  const { sim, rows, amounts, yields, log } = await simulateSaltRotation({ staggerMs: 10000 });
  const waits = yields.filter(y => y.reason === 'first-hit');
  assert.ok(waits.length > 0 && waits.every(w => !w.pending && !w.leased));
  assert.equal(new Set(waits.map(w => w.id)).size, waits.length);
  assert.equal(attacks(sim).length, 30);
  assert.equal(log.filter(e => e.event === 'occupation.firstHit.yield').length, waits.length);
  assert.ok(amounts.some(n => !n));
  for (const row of Object.values(rows)) {
    assert.equal(row.batchHitTargetCount, Number(row.batchHitCount > 0));
    assert.equal(row.batchObserveOnlyCount, Number(!row.batchRequestCount));
    if (!row.batchHitCount) assert.equal(saltTestResult(row).status, 'warning');
  }
});

const p4Boundary = Date.parse('2026-12-19T20:10:00+08:00');
const p4Origin = { state: 'idle', position: { x: 10, y: 10 }, legionID: 7 };
const p4Map = sites => ({ '10_10': tile(8, 7, 4), ...sites });

test('V8 P4：北京时间按每次出发分段，旧记录与跨时段恢复均不增加预算', () => {
  assert.equal(saltTestPhaseAt(p4Boundary - 1), 'early');
  assert.equal(saltTestPhaseAt(p4Boundary), 'late');
  assert.equal(saltTestPhaseAt(Date.parse('2026-12-20T12:09:59Z')), 'early');
  for (const [phase, hops, budget, floor] of [
    ['early', 1, 2, 45000], ['early', 2, 2, 45000], ['late', 1, 1, 55000], ['late', 2, 1, 55000],
    [undefined, 1, 1, 60000], [undefined, 2, 2, 60000],
  ]) {
    const saved = JSON.parse(JSON.stringify({ marchPhase: phase, target: { buildingHops: hops },
      acceleratedAt: p4Boundary + 3000, accelerationSucceeded: true, marchRemainingAfterMs: 23000 }));
    assert.equal(resolveMaxAccelerationAttempts(saved), budget);
    assert.equal(computeMarchCheckDeadlineMs(saved), saved.acceleratedAt + floor);
    saved.marchRemainingAfterMs = 91600;
    assert.equal(computeMarchCheckDeadlineMs(saved), saved.acceleratedAt + 91600);
  }
});

test('V8 P4：一跳与两跳使用同一时段规则，跨界不改在途策略，长行军不得提前攻击', async () => {
  for (const [hops, offset, duration, speeds, wait] of [
    [1, -1500, 100000, 2, 45000], [2, -120000, 100000, 2, 45000],
    [1, 0, 100000, 1, 55000], [2, 30000, 180000, 1, 90000],
  ]) {
    const buildings = p4Map(hops === 1 ? { '10_11': tile(1) } : { '10_11': tile(3, 7), '10_12': tile(1) });
    const sim = createSimulation({ startTime: p4Boundary + offset, buildings, strongholdId: '10_10',
      marchDurationMs: duration });
    const runner = sim.makeRunner('A', p4Origin);
    await runBatch(sim, runner);
    const sent = sim.calls.filter(c => c.cmd === 'war_speedup');
    assert.equal(sent.length, speeds, JSON.stringify(sim.calls));
    if (speeds === 2) assert.ok(sent[1].at - sent[0].at >= 3000);
    if (offset === -1500) assert.ok(sent[0].at < p4Boundary && sent[1].at > p4Boundary);
    assert.equal(attacks(sim).length, 1);
    assert.equal(attacks(sim)[0].at - sent.at(-1).at, wait);
  }
});

function p4Choose(sites, args = {}, roster = {}, extra = {}) {
  const coordinator = new SaltTestCoordinator({ random: () => 0 });
  const snapshot = { buildingData: p4Map(sites), rolesSnapshotComplete: true, roles: { A: p4Origin, ...roster }, ...extra };
  return coordinator.selectTarget({ battlefieldId: 'bf', legionId: 7, roleCodeId: 'A', role: p4Origin,
    snapshot, selectionPhase: 'late', ...args }).target?.buildingId ?? null;
}

test('V8 P4：前段保留高分，后段先中立再敌方，各自就近，过期预分配不能抢占优先级', () => {
  const near = '9_10', far = '10_12';
  const sites = { [near]: tile(1, -1, 1), '10_11': tile(3, 7), [far]: tile(2, 0, 6) };
  assert.equal(p4Choose(sites, { selectionPhase: 'early' }), far);
  assert.equal(p4Choose(sites, { preferredId: far, requirePreferred: true }), near);
  sites[near] = tile(1, 8, 6);
  sites[far] = tile(2, -1, 1);
  assert.equal(p4Choose(sites, { preferredId: near, requirePreferred: true }), far);
  sites[near] = tile(1, 8, 1);
  sites[far] = tile(2, 9, 6);
  assert.equal(p4Choose(sites), near);
  assert.equal(p4Choose(sites, {}, { B: { ...p4Origin, legionID: 8, position: { x: 9, y: 10 } } }), far);
  sites[near].memberV2 = { B: 1797682240 };
  assert.equal(p4Choose(sites, {}, { B: { ...p4Origin, legionID: 8 } }), far);
  sites[far].battleQueue = { unknown: 123 };
  assert.equal(p4Choose(sites), null);
});

test('V8 P4：中立点在本人图上有外团则选空敌点，两图归属冲突、成员未知或不完整时拒绝', () => {
  const sites = { '9_10': tile(1), '10_11': tile(3, 9) };
  const personalSnapshot = { rolesSnapshotComplete: true, roles: { A: p4Origin,
    B: { ...p4Origin, legionID: 8, position: { x: 9, y: 10 } } }, buildingData: p4Map(structuredClone(sites)) };
  assert.equal(p4Choose(sites, { personalSnapshot }), '10_11');
  personalSnapshot.buildingData['10_11'].belongsLegionId = 8;
  assert.equal(p4Choose(sites, { personalSnapshot }), null);
  assert.equal(p4Choose(sites, {}, {}, { rolesSnapshotComplete: false }), null);
  sites['9_10'].memberV2 = { missing: 1234 };
  sites['10_11'].memberV2 = null;
  assert.equal(p4Choose(sites), null);
});

test('V8 P4：敌方空点在行军途中出现外团，含跨 20:10 的行军均禁止攻击', async () => {
  for (const offset of [-10000, 0]) {
    const sim = createSimulation({ startTime: p4Boundary + offset, strongholdId: '10_10',
      buildings: p4Map({ '10_11': tile(1, 9) }), onSend({ cmd, roles, params }) {
        if (cmd === 'war_startmarch') roles.B = { state: 'idle', legionID: 9, position: params.target };
      } });
    const runner = sim.makeRunner('A', p4Origin);
    await runBatch(sim, runner);
    assert.equal(sim.calls.filter(c => c.cmd === 'war_startmarch').length, 1);
    assert.equal(attacks(sim).length, 0);
  }
});

test('V8 P4：默认每号处理 15 个点，第 16 个不出发，跨界下一程改为一次加速', async () => {
  const buildings = p4Map({});
  for (let y = 11; y <= 26; y++) buildings[`10_${y}`] = tile(1);
  const sim = createSimulation({ startTime: p4Boundary - 10000, buildings, strongholdId: '10_10' });
  const runner = sim.makeRunner('A', p4Origin, { maxTargets: undefined });
  await runBatch(sim, runner);
  assert.equal(runner.reportRow().batchHandledCount, 15);
  assert.equal(sim.calls.filter(c => c.cmd === 'war_startmarch').length, 15);
  assert.equal(sim.calls.filter(c => c.cmd === 'war_speedup').length, 16);
  assert.equal(attacks(sim).length, 15);
  assert.equal(buildings['10_26'].hP, 1);
});

test('V8 P4：前段 15 号 3 槽原始五轮地图，两次加速后每号命中与本人计数一致', async () => {
  const { sim, rows, amounts, group } = await simulateSaltRotation({
    extraHp: [80, 30, 50, 30], branches: true, maxTargets: 5, staggerMs: 750,
  });
  assert.equal(group.newCaptureCount, 7);
  assert.equal(group.attackCount, 280);
  assert.equal(attacks(sim).length, 280);
  assert.equal(sim.calls.filter(c => c.cmd === 'war_speedup').length, 120);
  assert.equal(amounts.reduce((a, b) => a + b, 0), 280);
  assert.ok(amounts.every(n => n >= 17 && n <= 20), amounts.join(','));
  for (const row of Object.values(rows)) {
    assert.equal(row.batchHandledCount, 5);
    assert.equal(row.batchHitCount, sim.roles[row.tokenId].aB);
    assert.equal(row.batchRequestCount, row.batchHitCount);
    const own = attacks(sim).filter(c => c.id === row.tokenId);
    for (let i = 1; i < own.length; i++) assert.ok(own[i].at - own[i - 1].at >= ATTACK_INTERVAL_MS);
  }
});

test('V8 P4：无人驻守的敌方备选仍要核对跨团认领、名单及归属', () => {
  const c = new SaltTestCoordinator();
  const group = c.getGroup('bf', 7);
  c.claimTarget('bf', 7, '9_10', 'A');
  c.claimTarget('bf', 8, '9_10', 'B');
  c.targetState(group, '9_10').belongsLegionId = 9;
  const permit = c.tryAcquireAttackPermit('bf', 7, '9_10', 'A', 3, { requireClearGarrison: true });
  assert.equal(permit.reason, 'cross-legion-target-conflict');
  const b = tile(1, 9);
  delete b.memberV2;
  assert.equal(p4Choose({ '9_10': b }), null);
  assert.equal(p4Choose({ '9_10': tile(1, -2) }), null);
  assert.equal(p4Choose({ '9_10': { ...tile(1, 9), defenders: [{ legionID: 10 }] } }), null);
});

test('V8 P4：后段仅有一个无人驻守的敌方点，允许行军，抵达核验后再发攻', async () => {
  const sim = createSimulation({ startTime: p4Boundary, strongholdId: '10_10',
    buildings: p4Map({ '10_11': tile(1, 9), '9_10': { ...tile(2), memberV2: { unknown: 1 } } }) });
  const runner = sim.makeRunner('A', p4Origin);
  await runBatch(sim, runner);
  assert.equal(runner.reportRow().batchHandledCount, 1);
  assert.deepEqual(attacks(sim).map(c => c.params.buildingId), ['10_11']);
  assert.equal(sim.buildings['9_10'].hP, 2);
});

test('V8 P4：模拟 15 个账号共用 5 槽跨时段处理 15 个点，不抢第 16 个点', async () => {
  // 首点已到达。其余每点 15 HP，响应、连接耗时、加速效果和道路均为合成数据。
  const { sim, rows, amounts, log, peak, group } = await simulateSaltRotation({
    startTime: p4Boundary - 350000, players: 15, capacity: 5, maxTargets: 15, hp: 15, extraHp: Array(15).fill(15),
  });
  const starts = log.filter(e => e.event === 'march.intent.saved');
  assert.equal(peak, 5);
  assert.equal(Object.keys(rows).length, 15);
  assert.ok(Object.values(rows).every(row => row.batchHandledCount === 15));
  assert.equal(sim.buildings['1_17'].hP, 15);
  assert.equal(group.newCaptureCount, 15);
  assert.equal(group.attackCount, 225);
  assert.equal(amounts.reduce((n, v) => n + v, 0), 225);
  assert.equal(starts.length, 210);
  const early = starts.filter(e => e.marchIntentAt < p4Boundary).length;
  assert.ok(early > 0 && early < starts.length);
  assert.equal(sim.calls.filter(c => c.cmd === 'war_speedup').length, starts.length + early);
  for (const intent of starts) {
    const before = intent.marchIntentAt < p4Boundary;
    assert.equal(intent.marchPhase, before ? 'early' : 'late');
    assert.equal(intent.maxAttempts, before ? 2 : 1);
    assert.equal(intent.minCheckMs, before ? 45000 : 55000);
  }
});
