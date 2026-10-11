import { XyzwLegionWarWebSocketClient } from '../xyzwLegionWarWebSocket.js';
import { mergeBattlefield, pick } from './model.js';

const COMMANDS = ['war_enterbattlefield', 'war_getbattlefieldinfo', 'war_teamsetbattleteam',
  'war_setbattleteam', 'war_startmarch', 'war_startattackbuilding'];

// Isolate stricter transaction behavior to the new task. The existing map page
// and general game WebSocket retain their existing behavior.
export class SaltOnceClient extends XyzwLegionWarWebSocketClient {
  constructor(options) {
    super(options);
    for (const cmd of COMMANDS) this.registry.register(cmd);
    this.closed = false;
    this.heartbeatStart = null;
  }
  send(cmd, params = {}, options = {}) {
    if (this.closed || !this.connected) throw new Error('盐场连接已断开');
    return super.send(cmd, params, options);
  }
  reconnect() { /* Reconnect only through a fresh entry + new session. Never replay queues. */ }
  sendWithPromise(cmd, params = {}, timeoutMs = 10000) {
    if (this.closed || !this.connected) return Promise.reject(new Error('盐场连接已断开'));
    const seq = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        delete this.promises[seq];
        this.sendQueue = this.sendQueue.filter(item => item.seq !== seq);
        reject(new Error(`盐场请求超时：${cmd}`));
      }, timeoutMs);
      this.promises[seq] = { resolve, reject, timer, originalCmd: cmd };
      try { this.send(cmd, params, { seq }); }
      catch (error) { clearTimeout(timer); delete this.promises[seq]; reject(error); }
    });
  }
  _handlePromiseResponse(packet) {
    const raw = packet._raw || packet;
    const cmd = String(packet.cmd || raw.cmd || '').toLowerCase();
    const resp = packet.resp ?? raw.resp;
    let id = resp;
    if (resp != null && Number(resp) !== 0) {
      if (!this.promises[id]) return; // Never match a late response to a new request.
    } else {
      const matches = Object.entries(this.promises).filter(([, p]) => cmd === `${p.originalCmd}resp`);
      if (matches.length !== 1) return;
      id = matches[0][0];
    }
    const pending = this.promises[id];
    if (!pending) return;
    if (cmd && cmd !== pending.originalCmd && cmd !== `${pending.originalCmd}resp` && !Number(raw.code)) return;
    delete this.promises[id];
    clearTimeout(pending.timer);
    const code = Number(packet.code ?? raw.code ?? 0);
    if (!Number.isFinite(code) || code !== 0) {
      const error = new Error(`盐场服务器错误 ${code}（${pending.originalCmd}）`);
      error.serverRejected = Number.isFinite(code) && code !== 0;
      error.code = code;
      pending.reject(error);
    } else pending.resolve(packet.rawData ?? packet.decodedBody ?? raw.decodedBody ?? packet.body ?? raw.body ?? {});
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
      clearTimeout(pending.timer);
      delete this.promises[id];
      pending.reject(new Error('盐场连接已断开；请求结果可能不明'));
    }
  }
  disconnect() {
    this.closed = true;
    this.messageListener = null;
    super.disconnect();
  }
}

export async function openSaltSession({ token, info, signal, Client = SaltOnceClient }) {
  if (signal.aborted) throw new Error('任务已停止');
  const url = 'wss://xxz-xyzw-new.hortorgames.com/agent'
    + `?p=${encodeURIComponent(token)}&e=x&sid2=${encodeURIComponent(info.sid)}&lang=chinese&sid2=${encodeURIComponent(info.sid)}`;
  const ws = new Client({ url, hint: info.battlefieldId, heartbeatMs: 5000 });
  let snapshot = { roles: {}, buildingData: {}, marches: {} }, roleCodeId;
  let revision = 0;
  const merge = data => {
    const bf = pick(data, 'battlefield');
    if (bf) { mergeBattlefield(snapshot, bf); revision++; }
  };
  ws.setMessageListener(merge);
  const abort = () => ws.disconnect();
  signal.addEventListener('abort', abort, { once: true });
  const close = () => { signal.removeEventListener('abort', abort); ws.disconnect(); };
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('盐场连接超时')), 10000);
      const onAbort = () => finish(new Error('任务已停止'));
      function finish(error) {
        clearTimeout(timer); signal.removeEventListener('abort', onAbort);
        error ? reject(error) : resolve();
      }
      signal.addEventListener('abort', onAbort, { once: true });
      ws.onConnect = () => finish();
      ws.onError = () => finish(new Error('盐场连接失败'));
      ws.onDisconnect = () => finish(new Error('盐场连接关闭'));
      ws.init();
    });
    const send = async (cmd, body = {}) => {
      if (signal.aborted) throw new Error('任务已停止');
      const result = await ws.sendWithPromise(cmd, { battlefieldId: info.battlefieldId, ...body }, 10000);
      merge(result);
      return result;
    };
    const entered = await send('war_enterbattlefield', { useGzip: true });
    roleCodeId = pick(entered, 'roleCodeId');
    if (roleCodeId == null || !String(roleCodeId)) throw new Error('进场响应缺少 roleCodeId');
    const refresh = async () => {
      const result = await send('war_getbattlefieldinfo');
      const bf = pick(result, 'battlefield');
      // A refresh must contain this role explicitly; stale cached state cannot
      // prove arrival or settlement. If the protocol only returns deltas, stop.
      if (!bf?.roles || !Object.prototype.hasOwnProperty.call(bf.roles, String(roleCodeId))) {
        throw new Error('战场刷新未返回本角色快照，无法核验状态');
      }
      // send() already merged this response. Preserve dynamic tile ownership
      // when a role-only refresh omits buildingData; otherwise static defaults
      // could overwrite a previously known friendly tile. New connections start
      // with a fresh snapshot and explicit null tile updates remain tombstones.
      snapshot.roles[String(roleCodeId)] = bf.roles[String(roleCodeId)] == null
        ? null : { ...bf.roles[String(roleCodeId)] };
      return snapshot.roles[String(roleCodeId)];
    };
    await refresh();
    return { send, refresh, close, roleCodeId: String(roleCodeId), battlefieldId: info.battlefieldId,
      get role() { return snapshot.roles[String(roleCodeId)]; },
      get snapshot() { return snapshot; }, get revision() { return revision; } };
  } catch (error) { close(); throw error; }
}
