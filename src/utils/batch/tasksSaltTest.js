import {
  ATTACK_INTERVAL_MS,
  MIN_MARCH_MS,
  NAVIGATION_VERSION,
  SALT_TEST_LABELS,
  createSaltTestRecordStore,
  pick,
} from '../saltTest/model.js';
import { openSaltTestSession } from '../saltTest/session.js';
import { SaltTestRunner, runSaltTestBatch, wait } from '../saltTest/runner.js';
import { SaltTestCoordinator } from '../saltTest/coordinator.js';
import { SALT_TEST_DIAGNOSTIC_VERSION, startSaltTestDiagnostic } from '../saltTest/diagnostics.js';

// SALT_TEST_V1_20261126
// 完全独立于 tasksSaltOnce.js：独立状态存储 xyzw_salt_test_v1、独立诊断库、独立 AbortController。
// 同时通过跨标签锁与原盐场参与一次批次锁互斥，确保两模块不能同时操作同一战场中的同一角色。

export function createTasksSaltTest(deps) {
  const {
    selectedTokens,
    tokens,
    tokenStore,
    tokenStatus,
    isRunning,
    shouldStop,
    connectionQueue,
    batchSettings,
    releaseConnectionSlot,
    addLog,
    saltTestRows,
  } = deps;

  let controller = null;
  let diagnostic = null;
  let accountDiagnostics = new Map();
  let sessionNumber = 0;

  const log = (id, text, type = 'info') => addLog({
    time: new Date().toLocaleTimeString(),
    type,
    message: `[盐场测试][${tokens.value.find(t => t.id === id)?.name || id}] ${text}`,
  });

  const stopSaltTest = () => controller?.abort();
  const isSaltTestRunning = () => controller !== null;

  async function connect(tokenId, signal) {
    let ownedMain = false;
    let slot = false;
    let session = null;
    const trace = accountDiagnostics.get(tokenId)?.scope({ sessionId: ++sessionNumber });
    trace?.record('account.connect.start', {});
    const cleanup = () => {
      session?.close();
      if (ownedMain) { tokenStore.closeWebSocketConnection(tokenId); ownedMain = false; }
      if (slot) { releaseConnectionSlot(tokenId); slot = false; }
    };
    try {
      while (connectionQueue.active >= Math.max(1, Number(batchSettings.maxActive) || 1)) await wait(250, signal);
      if (signal.aborted) throw new Error('任务已停止');
      if (connectionQueue.reserve) {
        if (!connectionQueue.reserve(tokenId)) throw new Error('账号连接名额已被占用');
      } else {
        connectionQueue.active++;
      }
      slot = true;
      let account = tokens.value.find(t => t.id === tokenId);
      if (!account) throw new Error('账号已删除');
      if (tokenStore.getWebSocketStatus(tokenId) !== 'connected') {
        ownedMain = true;
        tokenStore.createWebSocketConnection(tokenId, account.token, account.wsUrl);
        const end = Date.now() + (Number(batchSettings.connectionTimeout) || 10000);
        while (tokenStore.getWebSocketStatus(tokenId) !== 'connected') {
          if (Date.now() >= end) throw new Error('主连接超时');
          await wait(200, signal);
        }
      }
      if (signal.aborted) throw new Error('任务已停止');
      const response = await tokenStore.sendMessageWithPromise(tokenId, 'legion_getbattlefield', {}, 10000);
      const info = pick(response, 'info');
      trace?.record('main.entry.response', { battlefieldId: info?.battlefieldId, hasSid: info?.sid != null });
      if (info?.sid == null || !info?.battlefieldId) throw new Error('未取得盐场入口（请核对活动时间和报名状态）');
      account = tokens.value.find(t => t.id === tokenId);
      if (!account?.token) throw new Error('账号凭据不可用');
      if (ownedMain) { tokenStore.closeWebSocketConnection(tokenId); ownedMain = false; }
      session = await openSaltTestSession({ token: account.token, info, signal, diagnostic: trace });
      const active = session;
      return {
        send: active.send,
        refresh: active.refresh,
        roleCodeId: active.roleCodeId,
        battlefieldId: active.battlefieldId,
        get lastSeq() { return active.lastSeq; },
        get role() { return active.role; },
        get snapshot() { return active.snapshot; },
        close: cleanup,
      };
    } catch (error) {
      trace?.record('account.connect.failed', { message: error?.message, code: error?.code });
      cleanup();
      throw error;
    }
  }

  async function batchSaltTest(options = {}) {
    const ids = [...new Set(selectedTokens.value)];
    const statusRef = options?.tokenStatusRef || tokenStatus;
    const failedToStart = reason => {
      log('批次', reason, 'warning');
      return ids.map(tokenId => ({ tokenId, status: 'failed', exceptions: [reason] }));
    };
    if (!ids.length) return [];
    if (controller || isRunning.value) return failedToStart('已有批量任务正在运行，盐场测试未启动');
    if (!globalThis.navigator?.locks) {
      const reason = '浏览器不支持跨标签页锁，请使用 HTTPS 下的新版 Chrome/Edge';
      deps.message?.error(reason);
      return failedToStart(reason);
    }

    try {
      return await navigator.locks.request('xyzw-salt-test-batch-v1', { ifAvailable: true }, async testLock => {
        if (!testLock) return failedToStart('另一个标签页正在执行盐场测试，本次未启动');
        // 与原“盐场参与一次”批次锁协同互斥，确保两模块不会同时操作同一战场中的同一角色
        return navigator.locks.request('xyzw-salt-once-batch-v1', { ifAvailable: true }, async onceLock => {
          if (!onceLock) return failedToStart('检测到“盐场参与一次”正在运行，为防止并发操作同一角色，盐场测试未启动');
          if (controller || isRunning.value) return failedToStart('已有批量任务正在运行，盐场测试未启动');

          controller = new AbortController();
          const activeController = controller;
          const signal = activeController.signal;
          const accounts = ids.map((id, index) => ({
            accountRef: index + 1,
            accountName: tokens.value.find(t => t.id === id)?.name || `账号${index + 1}`,
          }));

          diagnostic = startSaltTestDiagnostic(accounts, {
            maxActive: batchSettings.maxActive,
            connectionTimeout: batchSettings.connectionTimeout,
            minMarchMs: MIN_MARCH_MS,
            acceleratedCheckMs: 60000,
            attackIntervalMs: ATTACK_INTERVAL_MS,
            navigationVersion: NAVIGATION_VERSION,
            enableAcceleration: options.enableAcceleration !== false,
            maxTargets: options.maxTargets ?? 5,
          });
          accountDiagnostics = new Map(ids.map((id, index) => [id, diagnostic.scope(accounts[index])]));
          sessionNumber = 0;

          let timer = null;
          let batchError = '';
          let coordinator = null;
          shouldStop.value = false;
          isRunning.value = true;
          log('批次', `启动盐场测试（版本 ${SALT_TEST_DIAGNOSTIC_VERSION}）；独立存储 xyzw_salt_test_v1；连续攻击冷却 6s、支持 war_speedup 单次加速、多军团独立调度`);

          try {
            saltTestRows.value = ids.map(tokenId => ({ tokenId, state: 'pending', attempts: 0, attackRound: 0 }));
            const records = createSaltTestRecordStore(globalThis.localStorage);
            const lastMessages = new Map();

            const update = record => {
              const index = saltTestRows.value.findIndex(row => row.tokenId === record.tokenId);
              if (index >= 0) saltTestRows.value[index] = { ...record };
              statusRef.value[record.tokenId] = record.state === 'occupied'
                ? 'completed'
                : ['failed', 'attack_unknown', 'dead', 'blocked'].includes(record.state)
                  ? 'failed'
                  : record.state === 'stopped' ? 'stopped' : 'running';

              const detail = `${SALT_TEST_LABELS[record.state] || record.state}`
                + `${record.legionId != null ? `；军团 ${record.legionId}` : ''}`
                + `${record.target ? `；目标 ${record.target.buildingId}` : ''}`
                + `${record.attackRound ? `；已攻 ${record.attackRound} 轮` : ''}`
                + `${record.occupiedTargets?.length ? `；已占领 ${record.occupiedTargets.length} 个` : ''}`
                + `${record.error ? `；${record.error}` : ''}`;

              if (lastMessages.get(record.tokenId) !== detail) {
                log(
                  record.tokenId,
                  detail,
                  record.state === 'occupied' ? 'success' : record.error ? 'warning' : 'info',
                );
                lastMessages.set(record.tokenId, detail);
              }
            };

            timer = setInterval(() => { if (shouldStop.value) activeController.abort(); }, 100);
            coordinator = new SaltTestCoordinator({ diagnostic });
            const runners = ids.map(tokenId => new SaltTestRunner({
              tokenId,
              records,
              connect,
              signal,
              coordinator,
              onUpdate: update,
              diagnostic: accountDiagnostics.get(tokenId),
              enableAcceleration: options.enableAcceleration !== false,
              maxTargets: options.maxTargets ?? 5,
            }));

            await runSaltTestBatch(runners, signal, { coordinator, diagnostic });
          } catch (error) {
            batchError = error?.message || String(error);
            log('批次', batchError, 'error');
          } finally {
            clearInterval(timer);
            try {
              for (const row of saltTestRows.value) {
                if (!['occupied', 'dead', 'blocked', 'failed', 'attack_unknown', 'occupation_pending', 'stopped'].includes(row.state)) {
                  row.state = signal.aborted ? 'stopped' : 'failed';
                  row.error = row.error || batchError || (signal.aborted ? '盐场测试已停止' : '盐场测试未返回终态');
                }
                statusRef.value[row.tokenId] = row.state === 'occupied' ? 'completed' : row.state === 'stopped' ? 'stopped' : 'failed';
              }
              const legionSummary = coordinator?.summarize?.() || {};
              diagnostic.finish(
                saltTestRows.value.map((row, index) => ({ ...row, ...accounts[index] })),
                legionSummary,
              );
              const occupiedCount = saltTestRows.value.reduce((sum, row) => sum + (row.occupiedTargets?.length || 0), 0);
              log('批次', `盐场测试结束：累计确认占领 ${occupiedCount} 个据点；请导出“盐场测试诊断 JSON”核验细节`);
            } finally {
              activeController.abort();
              controller = null;
              isRunning.value = false;
            }
          }

          return saltTestRows.value.map(row => ({
            tokenId: row.tokenId,
            status: row.state === 'occupied' ? 'completed' : row.state === 'stopped' ? 'stopped' : 'failed',
            exceptions: row.state === 'occupied' ? [] : [row.error || SALT_TEST_LABELS[row.state] || '盐场测试未完成'],
          }));
        });
      });
    } catch (error) {
      return failedToStart(`盐场测试启动或执行异常：${error?.message || String(error)}`);
    }
  }

  return { batchSaltTest, stopSaltTest, isSaltTestRunning };
}
