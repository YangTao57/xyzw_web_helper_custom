import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCELERATED_MARCH_CHECK_MS,
  ATTACK_INTERVAL_MS,
  MIN_MARCH_MS,
  MIN_RULE_ATTACK_INTERVAL_MS,
  SALT_TEST_STORAGE_KEY,
  arrived,
  computeAttackCooldownMs,
  createSaltTestRecordStore,
  detectRoleDeath,
  inspectBuildingOccupancy,
  saltTestNavigationPlan,
} from '../src/utils/saltTest/model.js';
import { SaltTestCoordinator } from '../src/utils/saltTest/coordinator.js';
import { SaltTestRunner, runSaltTestBatch } from '../src/utils/saltTest/runner.js';
import { SALT_TEST_DIAGNOSTIC_VERSION, SaltTestDiagnosticRecorder } from '../src/utils/saltTest/diagnostics.js';
import { evaluateAcceleration, inspectOwnMarch } from '../src/utils/saltTest/accelerator.js';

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
  const diagStorage = { saved: [], async save(r) { this.saved.push(r); }, async list() { return []; }, async read() { return null; } };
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
        state: options.battlefieldState ?? 'started',
        roles,
        buildingData: buildings,
        marches,
        legions: { [legionID]: { id: legionID, strongholdId: '2_2' } },
      };

      const refresh = async () => {
        for (const [mId, m] of Object.entries(marches)) {
          if (!options.neverArrive && now >= m.endTime && roles[m.roleCodeId]?.state === 'march') {
            roles[m.roleCodeId].state = 'idle';
            roles[m.roleCodeId].position = { ...m.target };
            delete marches[mId];
          }
        }
        return roles[id];
      };

      return {
        battlefieldId: 'bf-sim-1',
        roleCodeId: id,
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

test('行军加速规则：剩余<=10秒不加速、每次行军最多加速一次、超时不重复消耗、60秒后仍须核验真实到达', async () => {
  const marchInfoLow = inspectOwnMarch({
    marches: { '25': { marchId: 25, roleCodeId: 'A', endTime: 109000 } },
  }, 'A', null, 100000);
  const dLow = evaluateAcceleration({ record: {}, marchInfo: marchInfoLow });
  assert.equal(dLow.shouldAccelerate, false);
  assert.equal(dLow.reason, 'remaining-time-below-10s');

  // 正常加速一次并在 60 秒后仍通过真实坐标核验到达
  const simOk = createSimulation({
    buildings: { '1_2': { id: '1_2', type: 1, hP: 1, maxHP: 1, belongsLegionId: -1 } },
    marchDurationMs: 100000,
  });
  const rOk = simOk.makeRunner('A', { legionID: 7 });
  await runSaltTestBatch([rOk], simOk.controller.signal, { occupancyOptions: { allowSingleRoleSnapshot: true } });
  assert.equal(simOk.calls.filter(c => c.cmd === 'war_speedup').length, 1);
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

  // 60秒后若角色仍未真实到达，不能发送攻击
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
      '1_2': { id: '1_2', type: 1, hP: 4, maxHP: 4, belongsLegionId: -1 },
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
  const snap = sim.diagnostic.snapshot();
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
  assert.equal(a1.record.state, 'attack_unknown');
  assert.equal(a2.record.state, 'attack_unknown');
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

test('V3：页面刷新后新协调器自动回填跨军团目标认领与待核验状态，且诊断版本为 V4', async () => {
  assert.equal(SALT_TEST_DIAGNOSTIC_VERSION, 'SALT_TEST_V4_20261127');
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
    buildings: { '1_2': { id: '1_2', type: 1, hP: 5, maxHP: 5, belongsLegionId: -1 } },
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
  assert.equal(a1.record.state, 'attack_unknown');
  assert.ok(a1.record.pendingAttack, '延迟未结算必须保留 pendingAttack');
  assert.equal(a1.record.frozenTarget?.buildingId, '1_2');
  assert.equal(a2.record.state, 'attack_unknown');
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
