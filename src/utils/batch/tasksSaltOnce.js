import { createRecordStore, LABELS, pick } from '../saltField/model.js';
import { openSaltSession } from '../saltField/session.js';
import { SaltOnceRunner, runSaltBatch, wait } from '../saltField/runner.js';

export function createTasksSaltOnce(deps) {
  const { selectedTokens, tokens, tokenStore, tokenStatus, isRunning, shouldStop,
    connectionQueue, batchSettings, releaseConnectionSlot, addLog } = deps;
  let controller = null;
  const saltOnceRows = deps.saltOnceRows;
  const log = (id, text, type = 'info') => addLog({ time: new Date().toLocaleTimeString(), type,
    message: `[盐场一次][${tokens.value.find(t => t.id === id)?.name || id}] ${text}` });
  const stopSaltOnce = () => controller?.abort();
  const isSaltOnceRunning = () => controller !== null;
  async function connect(tokenId, signal) {
    let ownedMain = false, slot = false, session = null;
    const cleanup = () => {
      session?.close();
      if (ownedMain) { tokenStore.closeWebSocketConnection(tokenId); ownedMain = false; }
      if (slot) { releaseConnectionSlot(); slot = false; }
    };
    try {
      while (connectionQueue.active >= Math.max(1, Number(batchSettings.maxActive) || 1)) await wait(250, signal);
      if (signal.aborted) throw new Error('任务已停止');
      connectionQueue.active++; slot = true;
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
      if (info?.sid == null || !info?.battlefieldId) throw new Error('未取得盐场入口（请核对活动时间和报名状态）');
      account = tokens.value.find(t => t.id === tokenId);
      if (!account?.token) throw new Error('账号凭据不可用');
      // Release the main connection created by this task; leave borrowed connections intact.
      if (ownedMain) { tokenStore.closeWebSocketConnection(tokenId); ownedMain = false; }
      session = await openSaltSession({ token: account.token, info, signal });
      const active = session;
      return { send: active.send, refresh: active.refresh, roleCodeId: active.roleCodeId,
        battlefieldId: active.battlefieldId,
        get role() { return active.role; }, get snapshot() { return active.snapshot; },
        close: cleanup };
    } catch (error) { cleanup(); throw error; }
  }
  async function batchSaltOnce() {
    if (controller || isRunning.value || !selectedTokens.value.length) return;
    if (!globalThis.navigator?.locks) {
      deps.message?.error('浏览器不支持跨标签页锁，请使用 HTTPS 下的新版 Chrome/Edge'); return;
    }
    const ids = [...new Set(selectedTokens.value)];
    // Web Locks release automatically when a tab crashes and prevent two tabs
    // from performing the same read-check-write sequence at once.
    return navigator.locks.request('xyzw-salt-once-batch-v1', { ifAvailable: true }, async lock => {
      if (!lock) { deps.message?.warning('另一个标签页正在执行盐场任务'); return; }
      if (controller || isRunning.value) return;
      controller = new AbortController();
      const signal = controller.signal;
      shouldStop.value = false; isRunning.value = true;
      saltOnceRows.value = ids.map(tokenId => ({ tokenId, state: 'pending', attempts: 0 }));
      const records = createRecordStore(globalThis.localStorage), lastMessages = new Map();
      const update = record => {
        const index = saltOnceRows.value.findIndex(row => row.tokenId === record.tokenId);
        if (index >= 0) saltOnceRows.value[index] = { ...record };
        tokenStatus.value[record.tokenId] = record.state === 'completed' ? 'completed'
          : ['failed', 'unknown'].includes(record.state) ? 'failed' : record.state === 'stopped' ? 'stopped' : 'running';
        const detail = `${LABELS[record.state]}；尝试 ${record.attempts}/3${record.target ? `；目标 ${record.target.buildingId}` : ''}${record.error ? `；${record.error}` : ''}${record.proof ? `；${record.proof}` : ''}${record.observedRole ? `；角色 ${record.observedRole.state}，aB=${record.beforeAttack?.aB}→${record.observedRole.aB}，d=${record.beforeAttack?.d}→${record.observedRole.d}` : ''}`;
        if (lastMessages.get(record.tokenId) !== detail) {
          log(record.tokenId, detail, record.state === 'completed' ? 'success' : record.error ? 'warning' : 'info');
          lastMessages.set(record.tokenId, detail);
        }
      };
      const timer = setInterval(() => { if (shouldStop.value) controller?.abort(); }, 100);
      try {
        const runners = ids.map(tokenId => new SaltOnceRunner({ tokenId, records, connect, signal, onUpdate: update }));
        await runSaltBatch(runners, signal);
      } catch (error) {
        log('批次', error.message, 'error');
      } finally {
        clearInterval(timer);
        // Stopping before a runner is visited must not leave a misleading live status.
        for (const row of saltOnceRows.value) {
          if (!['completed', 'failed', 'unknown'].includes(row.state)) {
            row.state = signal.aborted ? 'stopped' : 'failed';
            tokenStatus.value[row.tokenId] = row.state;
          }
        }
        const done = saltOnceRows.value.filter(row => row.state === 'completed').length;
        log('批次', `结束：已确认完成 ${done}/${ids.length}；其余账号请查看状态和日志`);
        controller.abort(); controller = null; isRunning.value = false;
      }
    });
  }
  return { batchSaltOnce, stopSaltOnce, isSaltOnceRunning };
}
