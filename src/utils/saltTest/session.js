import { XyzwLegionWarWebSocketClient } from '../xyzwLegionWarWebSocket.js';
import { summarizeSaltResponse } from '../saltField/debug.js';
import { assertBattlefieldActive, mergeSaltTestBattlefield, pick } from './model.js';
import { saltTestBattlefieldEvidence } from './diagnostics.js';

// SALT_TEST_V1_20261126
// war_speedup 已由用户 2026-11-14 实操日志（server-monitor-main-1794658322542.json）证实：
// req = { battlefieldId, marchId }
export const SALT_TEST_COMMANDS = [
  'war_enterbattlefield',
  'war_getbattlefieldinfo',
  'war_teamsetbattleteam',
  'war_setbattleteam',
  'war_startmarch',
  'war_speedup',
  'war_startattackbuilding',
];

export class SaltTestClient extends XyzwLegionWarWebSocketClient {
  constructor(options) {
    super(options);
    this.diagnostic = options.diagnostic;
    for (const cmd of SALT_TEST_COMMANDS) this.registry.register(cmd);
    this.closed = false;
    this.heartbeatStart = null;
  }

  trace(event, detail) {
    this.diagnostic?.record(event, detail);
  }

  send(cmd, params = {}, options = {}) {
    if (this.closed || !this.connected) throw new Error('盐场测试连接已断开');
    return super.send(cmd, params, options);
  }

  reconnect() {
    /* 禁止底层静默重连或重放队列，必须通过独立回连与状态核验恢复 */
  }

  sendWithPromise(cmd, params = {}, timeoutMs = 10000) {
    if (this.closed || !this.connected) return Promise.reject(new Error('盐场测试连接已断开'));
    const seq = ++this.seq;
    this.diagnostic?.record('transport.request', { cmd, seq, body: params, timeoutMs });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        delete this.promises[seq];
        this.sendQueue = this.sendQueue.filter(item => item.seq !== seq);
        this.diagnostic?.record('transport.timeout', { cmd, seq, timeoutMs });
        reject(Object.assign(new Error(`盐场测试请求超时：${cmd}`), { seq, timeout: true }));
      }, timeoutMs);
      this.promises[seq] = { resolve, reject, timer, originalCmd: cmd, seq };
      try {
        this.send(cmd, params, { seq });
      } catch (error) {
        clearTimeout(timer);
        delete this.promises[seq];
        reject(error);
      }
    });
  }

  _handlePromiseResponse(packet) {
    const raw = packet._raw || packet;
    const cmd = String(packet.cmd || raw.cmd || '').toLowerCase();
    const resp = packet.resp ?? raw.resp;
    let id = resp;
    if (resp != null && Number(resp) !== 0) {
      if (!this.promises[id]) {
        this.trace('response.unmatched', {
          cmd,
          resp,
          code: packet.code ?? raw.code ?? null,
          pending: Object.entries(this.promises).map(([seq, item]) => ({ seq, command: item.originalCmd })),
        });
        return;
      }
    } else {
      const matches = Object.entries(this.promises).filter(([, p]) => cmd === `${p.originalCmd}resp`);
      if (matches.length !== 1) {
        this.trace('response.without-unique-command-match', {
          cmd,
          resp,
          code: packet.code ?? raw.code ?? null,
          pending: Object.entries(this.promises).map(([seq, item]) => ({ seq, command: item.originalCmd })),
        });
        return;
      }
      id = matches[0][0];
    }
    const pending = this.promises[id];
    if (!pending) return;
    if (cmd && cmd !== pending.originalCmd && cmd !== `${pending.originalCmd}resp` && !Number(raw.code)) {
      this.trace('response.command-mismatch', {
        requested: pending.originalCmd,
        received: cmd,
        resp,
        code: packet.code ?? raw.code ?? null,
      });
      return;
    }
    delete this.promises[id];
    clearTimeout(pending.timer);
    const code = Number(packet.code ?? raw.code ?? 0);
    const diagnosticBody = packet.rawData ?? packet.decodedBody ?? raw.decodedBody ?? packet.body ?? raw.body;
    this.diagnostic?.record('transport.response.matched', {
      command: pending.originalCmd,
      requestSeq: Number(id),
      cmd,
      seq: packet.seq ?? raw.seq,
      resp,
      code,
      body: pick(diagnosticBody, 'battlefield') ? '[战场内容见battlefield.packet]' : diagnosticBody,
    });
    const responseDetails = summarizeSaltResponse(packet, raw);
    if (!Number.isFinite(code) || code !== 0) {
      const error = new Error(`盐场测试服务器错误 ${code}（${pending.originalCmd}）`);
      error.serverRejected = Number.isFinite(code) && code !== 0;
      error.code = code;
      error.requestSeq = Number(id);
      error.serverResponse = responseDetails;
      this.trace('response.rejected', { command: pending.originalCmd, requestSeq: Number(id), response: responseDetails });
      pending.reject(error);
    } else {
      const resolved = packet.rawData ?? packet.decodedBody ?? raw.decodedBody ?? packet.body ?? raw.body ?? {};
      this.trace('response.accepted', { command: pending.originalCmd, requestSeq: Number(id), response: responseDetails });
      pending.resolve(resolved);
    }
  }

  _setupHeartbeat() {
    this.heartbeatTimer = setInterval(() => {
      if (!this.closed && this.connected) this.sendHeartbeat();
    }, this.heartbeatInterval);
  }

  _clearTimers() {
    super._clearTimers();
    clearTimeout(this.heartbeatStart);
    this.sendQueue = [];
    for (const [id, pending] of Object.entries(this.promises)) {
      this.diagnostic?.record('transport.closed.pending', { seq: Number(id), cmd: pending.originalCmd });
      clearTimeout(pending.timer);
      delete this.promises[id];
      pending.reject(Object.assign(new Error('盐场测试连接已断开；请求结果可能不明'), { seq: Number(id), disconnected: true }));
    }
  }

  disconnect() {
    this.closed = true;
    this.messageListener = null;
    super.disconnect();
  }
}

export async function openSaltTestSession({ token, info, signal, Client = SaltTestClient, diagnostic = null }) {
  const trace = (event, detail) => { diagnostic?.record(event, detail); };
  if (signal.aborted) throw new Error('任务已停止');
  const url = 'wss://xxz-xyzw-new.hortorgames.com/agent'
    + `?p=${encodeURIComponent(token)}&e=x&sid2=${encodeURIComponent(info.sid)}&lang=chinese&sid2=${encodeURIComponent(info.sid)}`;
  const ws = new Client({ url, hint: info.battlefieldId, heartbeatMs: 5000, diagnostic });
  let snapshot = { roles: {}, buildingData: {}, marches: {} };
  let roleCodeId;
  let revision = 0;
  let lastMapEvidence = null;

  const merge = (data, source = 'push-or-response', full = false) => {
    const bf = pick(data, 'battlefield');
    if (diagnostic) {
      try {
        const incomingRole = roleCodeId ?? pick(data, 'roleCodeId');
        const raw = data?._raw || data;
        const evidence = saltTestBattlefieldEvidence(bf, incomingRole);
        if (evidence?.buildingData) {
          const signature = JSON.stringify(evidence.buildingData);
          if (signature === lastMapEvidence) evidence.buildingData = { $unchangedFromPreviousMap: true };
          else lastMapEvidence = signature;
        }
        diagnostic.record('battlefield.packet', {
          source,
          roleCodeId: incomingRole,
          cmd: data?.cmd ?? raw?.cmd,
          seq: data?.seq ?? raw?.seq,
          resp: data?.resp ?? raw?.resp,
          code: data?.code ?? raw?.code,
          revisionBefore: revision,
          battlefield: evidence,
          bodyKeys: data && typeof data === 'object' ? Object.keys(data) : [],
        });
      } catch {
        diagnostic.record('diagnostic.packet.failed', { source, revisionBefore: revision });
      }
    }
    // The socket listener also sees stale, rejected and unmatched responses. Apply replies only after matching the pending request.
    const cmd = String(data?.cmd ?? data?._raw?.cmd ?? '').toLowerCase();
    if (bf && !(source === 'socket' && cmd.endsWith('resp'))) {
      mergeSaltTestBattlefield(snapshot, bf, { full });
      revision++;
    }
  };

  ws.setMessageListener(data => merge(data, 'socket'));
  const abort = () => ws.disconnect();
  signal.addEventListener('abort', abort, { once: true });
  const close = () => { signal.removeEventListener('abort', abort); ws.disconnect(); };

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('盐场测试连接超时')), 10000);
      const onAbort = () => finish(new Error('任务已停止'));
      function finish(error) {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        error ? reject(error) : resolve();
      }
      signal.addEventListener('abort', onAbort, { once: true });
      ws.onConnect = () => {
        trace('websocket.connected', { battlefieldId: info.battlefieldId });
        finish();
      };
      ws.onError = error => {
        trace('websocket.error', { battlefieldId: info.battlefieldId, message: error?.message || 'WebSocket error' });
        finish(new Error('盐场测试连接失败'));
      };
      ws.onDisconnect = event => {
        trace('websocket.closed', {
          battlefieldId: info.battlefieldId,
          code: event?.code ?? null,
          reason: event?.reason ?? '',
        });
        finish(new Error('盐场测试连接关闭'));
      };
      ws.init();
    });

    const send = async (cmd, body = {}) => {
      if (signal.aborted) throw new Error('任务已停止');
      if (!['war_getbattlefieldinfo', 'war_enterbattlefield'].includes(cmd)) assertBattlefieldActive(snapshot);
      const requestBody = { battlefieldId: info.battlefieldId, ...body };
      const requestSeq = ws.seq + 1;
      trace('command.request', { cmd, seq: requestSeq, body: requestBody, roleCodeId: roleCodeId ?? null });
      try {
        const result = await ws.sendWithPromise(cmd, requestBody, 10000);
        merge(result, 'resolved-body', cmd === 'war_getbattlefieldinfo');
        if (!pick(result, 'battlefield')) diagnostic?.record('command.result.body', { cmd, seq: requestSeq, body: result });
        return result;
      } catch (error) {
        trace('command.failed', {
          cmd,
          seq: error?.requestSeq ?? error?.seq ?? requestSeq,
          message: error?.message || String(error),
          code: error?.code ?? null,
          serverRejected: Boolean(error?.serverRejected),
          serverResponse: error?.serverResponse ?? null,
        });
        throw error;
      }
    };

    const entered = await send('war_enterbattlefield', { useGzip: true });
    roleCodeId = pick(entered, 'roleCodeId');
    if (roleCodeId == null || !String(roleCodeId)) throw new Error('进场响应缺少 roleCodeId');

    const refresh = async () => {
      const result = await send('war_getbattlefieldinfo');
      const bf = pick(result, 'battlefield');
      if (!bf?.roles || !Object.hasOwn(bf.roles, String(roleCodeId)) || !bf.roles[String(roleCodeId)]) {
        throw new Error('战场刷新未返回本角色快照，无法核验状态');
      }
      snapshot.roles[String(roleCodeId)] = bf.roles[String(roleCodeId)] == null
        ? null
        : { ...bf.roles[String(roleCodeId)] };
      const current = snapshot.roles[String(roleCodeId)];
      trace('battlefield.refresh', {
        battlefieldId: info.battlefieldId,
        roleCodeId: String(roleCodeId),
        role: current ? {
          state: current.state,
          position: current.position,
          legionID: current.legionID,
          aB: current.aB,
          d: current.d,
          killCnt: current.killCnt,
          revive: current.revive,
        } : null,
        dynamicBuildingCount: Object.keys(snapshot.buildingData).length,
        roleCount: Object.keys(snapshot.roles).length,
        marchCount: Object.keys(snapshot.marches || {}).length,
        revision,
      });
      return current;
    };

    await refresh();
    return {
      send,
      refresh,
      close,
      roleCodeId: String(roleCodeId),
      battlefieldId: info.battlefieldId,
      get lastSeq() { return ws.seq; },
      get role() { return snapshot.roles[String(roleCodeId)]; },
      get snapshot() { return snapshot; },
      get revision() { return revision; },
    };
  } catch (error) {
    trace('session.open.failed', {
      battlefieldId: info.battlefieldId,
      message: error?.message || String(error),
      code: error?.code ?? null,
    });
    close();
    throw error;
  }
}
