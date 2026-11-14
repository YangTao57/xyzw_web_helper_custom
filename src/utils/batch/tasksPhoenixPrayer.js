import { safeError } from '../campReadOnly.js';
import { runPhoenixPrayer } from './phoenixPrayer.js';

export async function batchPhoenixPrayer(d) {
  if (d.isBusy() || !d.selectedTokens.value.length) return;
  if (!globalThis.navigator?.locks?.request) {
    d.message.error('浏览器不支持跨标签互斥，请在 HTTPS 或 localhost 打开');
    return;
  }
  await navigator.locks.request('xyzw-phoenix-prayer', { ifAvailable: true }, async lock => {
    if (!lock || d.isBusy()) { d.message.warning('已有任务在运行'); return; }
    const selected = [...new Set(d.selectedTokens.value)];
    d.isRunning.value = true;
    d.shouldStop.value = false;
    let lease;
    try {
      lease = await d.acquireLease();
      for (const id of selected) {
        if (d.shouldStop.value) break;
        const name = d.tokens.value.find(t => t.id === id)?.name ?? String(id);
        const log = (message, type = 'info') => d.addLog({
          time: new Date().toLocaleTimeString(), type, message: `[凤仪祈愿][${name}] ${message}`,
        });
        let connected = false;
        try {
          d.currentRunningTokenId.value = id;
          d.tokenStatus.value[id] = 'running';
          await d.openReadOnly(id, () => d.shouldStop.value);
          connected = true;
          const token = d.tokens.value.find(t => t.id === id);
          const result = await runPhoenixPrayer({
            storage: localStorage, stopped: () => d.shouldStop.value, log, expectedRole: token?.roleId,
            send: async (cmd, args) => {
              if (d.shouldStop.value) throw new Error('用户已停止');
              const reply = await d.tokenStore.sendMessageWithPromise(id, cmd, args, 10000);
              await new Promise(resolve => setTimeout(resolve, 1000));
              return reply;
            },
          });
          d.tokenStatus.value[id] = 'completed';
          log(result);
        } catch (error) {
          d.tokenStatus.value[id] = 'failed';
          log(safeError(error), 'warning');
        } finally {
          if (connected) await d.closeReadOnly(id);
        }
      }
    } finally {
      try { await d.releaseLease(lease); }
      finally { d.currentRunningTokenId.value = null; d.isRunning.value = false; }
    }
  });
}
