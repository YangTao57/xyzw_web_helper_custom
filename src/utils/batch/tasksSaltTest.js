import {
  ATTACK_INTERVAL_MS,
  DEFAULT_SALT_TEST_MAX_TARGETS,
  SALT_TEST_PHASES,
  MIN_MARCH_MS,
  NAVIGATION_VERSION,
  saltTestRowLabel,
  saltTestResult,
  createSaltTestRecordStore,
  pick,
} from '../saltTest/model.js';
import { openSaltTestSession } from '../saltTest/session.js';
import { SaltTestRunner, abortError, runSaltTestBatch, wait } from '../saltTest/runner.js';
import { SaltTestCoordinator } from '../saltTest/coordinator.js';
import { SALT_TEST_DIAGNOSTIC_VERSION, startSaltTestDiagnostic } from '../saltTest/diagnostics.js';

// SALT_TEST_V1_20261126
// 完全独立于 tasksSaltOnce.js：独立状态存储 xyzw_salt_test_v1、独立诊断库、独立 AbortController。
// 同时通过跨标签锁与原盐场参与一次批次锁互斥，确保两模块不能同时操作同一战场中的同一角色。

// Queue only this batch's callers; reserve from the same global slots used by other tasks.
export function createSaltTestSlotQueue(slots, limit, releaseSlot, now = Date.now) {
  const tickets = [];
  let timer;
  // Recovery first. After two normal attack intervals, keep FIFO order even
  // when fresh low-count callers keep joining the queue.
  function takeNext() {
    const at = now();
    const rank = t => t.pending ? 0
      : at - t.since >= 2 * ATTACK_INTERVAL_MS ? 1
        : t.arrival && !t.hits ? 2 : 3;
    let best = 0;
    for (let i = 1; i < tickets.length; i++) {
      const a = tickets[i], b = tickets[best];
      const priority = rank(a) - rank(b);
      if (priority < 0 || (priority === 0 && rank(a) >= 2
        && (a.hits - b.hits || a.targetHits - b.targetHits) < 0)) best = i;
    }
    return tickets.splice(best, 1)[0];
  }
  function drain() {
    clearTimeout(timer);
    while (tickets.length && slots.active < Math.max(1, Number(limit()) || 1)) {
      const ticket = takeNext();
      ticket.signal.removeEventListener('abort', ticket.cancel);
      if (ticket.signal.aborted) { ticket.reject(abortError()); continue; }
      if (slots.reserve && !slots.reserve(ticket.id)) { ticket.reject(new Error('账号连接名额已被占用')); continue; }
      if (!slots.reserve) slots.active++;
      ticket.resolve();
    }
    if (tickets.length) timer = setTimeout(drain, 250); // another task may release without notifying us
  }
  return {
    get waiting() { return tickets.length; },
    canReuse(hits, movingOn) {
      const at = now();
      return tickets.length > 0 && tickets.every(t => !t.pending && t.hits > 0
        && at - t.since < 2 * ATTACK_INTERVAL_MS && (movingOn || t.hits >= hits));
    },
    acquire(id, signal, { pending = false, arrival = false, hits = 0, targetHits = 0 } = {}) {
      if (signal.aborted) return Promise.reject(abortError());
      return new Promise((resolve, reject) => {
        const ticket = { id, resolve, reject, signal, pending, arrival, hits, targetHits, since: now(), cancel() {
          const index = tickets.indexOf(ticket);
          if (index >= 0) tickets.splice(index, 1);
          reject(abortError());
          drain();
        } };
        tickets.push(ticket);
        signal.addEventListener('abort', ticket.cancel, { once: true });
        drain();
      });
    },
    release(id) { releaseSlot(id); drain(); },
  };
}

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
  const slots = createSaltTestSlotQueue(connectionQueue, () => batchSettings.maxActive, releaseConnectionSlot);

  const log = (id, text, type = 'info') => addLog({
    time: new Date().toLocaleTimeString(),
    type,
    message: `[盐场测试][${tokens.value.find(t => t.id === id)?.name || id}] ${text}`,
  });

  const stopSaltTest = () => controller?.abort();
  const isSaltTestRunning = () => controller !== null;

  async function connect(tokenId, signal, expectedRoleId, priority = {}) {
    let ownedMain = false;
    let slot = false;
    let session = null;
    const trace = accountDiagnostics.get(tokenId)?.scope({ sessionId: ++sessionNumber });
    trace?.record('account.connect.start', { ...priority, waiting: slots.waiting });
    const cleanup = () => {
      session?.close();
      session = null;
      if (ownedMain) { tokenStore.closeWebSocketConnection(tokenId); ownedMain = false; }
      if (slot) { slots.release(tokenId); slot = false; }
    };
    try {
      const queuedAt = Date.now();
      await slots.acquire(tokenId, signal, priority);
      slot = true;
      if (signal.aborted) throw abortError();
      const acquiredAt = Date.now();
      trace?.record('account.slot.acquired', { queueMs: acquiredAt - queuedAt, active: connectionQueue.active,
        waiting: slots.waiting, ...priority });
      let account = tokens.value.find(t => t.id === tokenId);
      if (!account) throw new Error('账号已删除');
      if (tokenStore.getWebSocketStatus(tokenId) !== 'connected') {
        ownedMain = true;
        tokenStore.createWebSocketConnection(tokenId, account.token, account.wsUrl);
        const end = Date.now() + (Number(batchSettings.connectionTimeout) || 10000);
        while (tokenStore.getWebSocketStatus(tokenId) !== 'connected') {
          if (Date.now() >= end) throw Object.assign(new Error('主连接超时'), { entryUnavailable: true });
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
      session = await openSaltTestSession({ token: account.token, info, signal, expectedRoleId, diagnostic: trace });
      trace?.record('account.connect.ready', { entryMs: Date.now() - acquiredAt, totalMs: Date.now() - queuedAt });
      const active = session;
      return {
        send: active.send,
        refresh: active.refresh,
        takeInitialRole: active.takeInitialRole,
        roleCodeId: active.roleCodeId,
        battlefieldId: active.battlefieldId,
        get lastSeq() { return active.lastSeq; },
        get role() { return active.role; },
        get snapshot() { return active.snapshot; },
        get revision() { return active.revision; },
        get fullObservation() { return active.fullObservation; },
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

          const maxTargets = options.maxTargets ?? DEFAULT_SALT_TEST_MAX_TARGETS;
          diagnostic = startSaltTestDiagnostic(accounts, {
            maxActive: batchSettings.maxActive,
            slotPolicy: 'first-hit-v3',
            connectionTimeout: batchSettings.connectionTimeout,
            minMarchMs: MIN_MARCH_MS,
            phaseSwitchBeijing: '20:10',
            marchPolicies: SALT_TEST_PHASES,
            attackIntervalMs: ATTACK_INTERVAL_MS,
            navigationVersion: NAVIGATION_VERSION,
            enableAcceleration: options.enableAcceleration !== false,
            maxTargets,
          });
          accountDiagnostics = new Map(ids.map((id, index) => [id, diagnostic.scope(accounts[index])]));
          sessionNumber = 0;

          let timer = null;
          let batchError = '';
          let coordinator = null;
          shouldStop.value = false;
          isRunning.value = true;
          log('批次', `启动盐场测试 ${SALT_TEST_DIAGNOSTIC_VERSION} P4，每号最多 ${maxTargets} 个据点，北京时间 20:10 起就近选点，个人冷却 6s`);

          try {
            saltTestRows.value = ids.map(tokenId => ({ tokenId, state: 'pending', attempts: 0, attackRound: 0 }));
            const records = createSaltTestRecordStore(globalThis.localStorage);
            const lastMessages = new Map();

            const update = record => {
              const index = saltTestRows.value.findIndex(row => row.tokenId === record.tokenId);
              if (index >= 0) saltTestRows.value[index] = { ...record };
              const { status } = saltTestResult(record);
              statusRef.value[record.tokenId] = status;

              const detail = saltTestRowLabel(record)
                + `${record.legionId != null ? `；军团 ${record.legionId}` : ''}`
                + `${record.target ? `；目标 ${record.target.buildingId}` : ''}`
                + `；本批发攻 ${record.batchRequestCount || 0} 次，个人命中 ${record.batchHitCount || 0} 次`
                + (record.batchFinished ? `，命中 ${record.batchHitTargetCount} 个点，纯观察 ${record.batchObserveOnlyCount} 个点` : '')
                + (record.batchRecoveredHits ? `，核销旧攻击 ${record.batchRecoveredHits} 次` : '')
                + `${record.occupiedTargets?.length ? `；本批新增 ${record.batchOccupiedCount || 0}、账号累计 ${record.occupiedTargets.length} 个` : ''}`
                + `${record.error || record.finishReason ? `；${record.error || record.finishReason}` : ''}`;

              if (lastMessages.get(record.tokenId) !== detail) {
                log(
                  record.tokenId,
                  detail,
                  status === 'completed' ? 'success'
                    : record.error || ['warning', 'partial', 'failed'].includes(status) ? 'warning' : 'info',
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
              slotQueue: slots,
              signal,
              coordinator,
              onUpdate: update,
              diagnostic: accountDiagnostics.get(tokenId),
              enableAcceleration: options.enableAcceleration !== false,
              maxTargets,
            }));

            await runSaltTestBatch(runners, signal, { coordinator, diagnostic });
          } catch (error) {
            batchError = error?.message || String(error);
            log('批次', batchError, 'error');
          } finally {
            clearInterval(timer);
            try {
              for (const row of saltTestRows.value) {
                if (saltTestResult(row).status === 'running') {
                  row.state = signal.aborted ? 'stopped' : 'failed';
                  row.error = row.error || batchError || (signal.aborted ? '盐场测试已停止' : '盐场测试未返回终态');
                }
                row.batchFinished = true;
                const result = saltTestResult(row);
                row.resultStatus = result.status;
                row.verificationRequired = result.verificationRequired;
                row.resultLabel = saltTestRowLabel(row);
                statusRef.value[row.tokenId] = row.resultStatus;
              }
              const legionSummary = coordinator?.summarize?.() || {};
              await diagnostic.finish(
                saltTestRows.value.map((row, index) => ({ ...row, ...accounts[index] })),
                legionSummary,
              );
              const groups = Object.values(legionSummary).flatMap(Object.values);
              const added = groups.reduce((sum, g) => sum + g.batchOccupiedCount, 0);
              const peak = Math.max(0, ...groups.flatMap(g => g.targets.map(t => t.peakInFlight)));
              const total = groups.reduce((sum, g) => sum + g.occupiedTargets.length, 0);
              const rows = saltTestRows.value;
              const participants = rows.filter(row => row.batchHitCount > 0).length;
              const hits = rows.reduce((sum, row) => sum + (row.batchHitCount || 0), 0);
              const observedOnly = rows.filter(row => row.state === 'occupied' && !row.batchHitCount).length;
              const pending = rows.filter(row => row.verificationRequired).length;
              const waiting = rows.filter(row => row.state === 'teammate_frozen').length;
              log('批次', `盐场测试结束，本批个人命中 ${participants}/${rows.length} 号，共 ${hits} 次，已占领但无本批命中 ${observedOnly} 号`
                + `，本人待核验 ${pending} 号，因队友冻结暂停 ${waiting} 号`
                + `，本批新增占领 ${added} 个，军团累计确认 ${total} 个，单点在途峰值 ${peak}`,
                observedOnly || pending || waiting ? 'warning' : 'info');
            } finally {
              activeController.abort();
              controller = null;
              isRunning.value = false;
            }
          }

          return saltTestRows.value.map(saltTestResult);
        });
      });
    } catch (error) {
      return failedToStart(`盐场测试启动或执行异常：${error?.message || String(error)}`);
    }
  }

  return { batchSaltTest, stopSaltTest, isSaltTestRunning };
}
