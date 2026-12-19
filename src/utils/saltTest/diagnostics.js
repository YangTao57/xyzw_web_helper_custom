import { openDB } from 'idb';
import { diagnosticValue } from '../saltField/diagnostics.js';
import { saltTestNavigationPlan } from './model.js';

export const SALT_TEST_DIAGNOSTIC_VERSION = 'SALT_TEST_V8_20261207';
const PATCH_VERSION = 'SALT_TEST_V8_20261219_P4';
const SOURCE_BASELINE = '19e4dd58ca19556b3efc35ff280456853ac523d4';
const DB_NAME = 'xyzw-salt-test-diagnostics-v1';
const MAX_BATCHES = 5;
// These are chunk sizes. A run may contain any number of chunks.
const CHUNK_BYTES = 512 * 1024;
const CHUNK_EVENTS = 256;
const encoder = new TextEncoder();
const listeners = new Set();
const memoryRuns = new Map();
let current = null;
let database;

function db() {
  if (!database) {
    database = openDB(DB_NAME, 2, {
      upgrade(instance, oldVersion, _newVersion, tx) {
        const runs = oldVersion === 0
          ? instance.createObjectStore('runs', { keyPath: 'runId' })
          : tx.objectStore('runs');
        runs.createIndex('startedAt', 'startedAt');
        instance.createObjectStore('eventChunks', { keyPath: ['runId', 'start'] });
      },
      blocking(_currentVersion, _blockedVersion, event) {
        event.target.close();
        database = null;
      },
      terminated() { database = null; },
    }).catch(error => { database = null; throw error; });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('打开诊断数据库超时，请关闭旧版本标签页后重试')), 8000);
    database.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

const chunkRange = id => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);

function rowStatus(run) {
  return {
    runId: run.runId, startedAt: run.startedAt, finishedAt: run.finishedAt,
    bytes: run.bytes, droppedEvents: run.droppedEvents, storageWarning: run.storageWarning,
    eventCount: run.eventCount ?? run.events?.length ?? 0, accountCount: run.accounts.length,
  };
}

const browserStorage = {
  async append(meta, chunks, firstWrite) {
    const instance = await db();
    const tx = instance.transaction(['runs', 'eventChunks'], 'readwrite');
    const runs = tx.objectStore('runs');
    const archive = tx.objectStore('eventChunks');
    // Abort a stalled transaction, so a later retry cannot be overtaken by an old write.
    const timer = setTimeout(() => { try { tx.abort(); } catch { /* already settled */ } }, 15000);
    try {
      if (!firstWrite && !(await runs.getKey(meta.runId))) throw new Error('本批历史已轮换');
      const writes = chunks.map(chunk => archive.put({ runId: meta.runId, ...chunk }));
      await Promise.all([runs.put(meta), ...writes]);
      if (firstWrite) {
        const ids = await runs.index('startedAt').getAllKeys();
        await Promise.all(ids.slice(0, -MAX_BATCHES).flatMap(id => [runs.delete(id), archive.delete(chunkRange(id))]));
      }
      await tx.done;
    } catch (error) {
      try { tx.abort(); } catch { /* already settled */ }
      await tx.done.catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
    }
  },
  async list() {
    const store = (await db()).transaction('runs').store;
    const rows = [];
    let cursor = await store.index('startedAt').openCursor(null, 'prev');
    while (cursor && rows.length < MAX_BATCHES) {
      rows.push(rowStatus(cursor.value));
      cursor = await cursor.continue();
    }
    return rows;
  },
  async source(id, end = null) {
    const tx = (await db()).transaction(['runs', 'eventChunks']);
    const run = await tx.objectStore('runs').get(id);
    if (!run) return null;
    if (Array.isArray(run.events)) {
      // V1 stored an array in the run itself, including its original droppedEvents.
      const { events, ...meta } = run;
      const chunks = [];
      for (let i = 0; i < events.length; i += CHUNK_EVENTS) {
        const entries = events.slice(i, i + CHUNK_EVENTS).map(event => JSON.stringify(event));
        chunks.push({ start: i, count: entries.length, body: new Blob([entries.join(',\n')]) });
      }
      return { meta, chunks };
    }
    const range = end == null ? chunkRange(id) : IDBKeyRange.bound([id, 0], [id, end], false, true);
    const chunks = await tx.objectStore('eventChunks').getAll(range);
    let count = 0;
    for (const chunk of chunks) {
      if (chunk.start !== count || chunk.count < 1 || !(chunk.body instanceof Blob)) {
        throw new Error('诊断事件分块不连续，请保留本机记录');
      }
      count += chunk.count;
    }
    if (count !== (end ?? run.eventCount)) throw new Error('诊断事件条数与已保存批次不符，请保留本机记录');
    return { meta: run, chunks };
  },
};

function jsonBlob({ meta, chunks }) {
  const header = JSON.stringify(meta);
  const parts = [header.slice(0, -1), ',"events":[\n'];
  for (const chunk of chunks) {
    if (chunk.start) parts.push(',\n');
    parts.push(chunk.body);
  }
  parts.push('\n]}');
  return new Blob(parts, { type: 'application/json;charset=utf-8' });
}

// Describe changes to an already redacted JSON value. [path] deletes; [path, value] sets (including null).
function collectEdits(before, after, path, edits) {
  if (before === after) return;
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object'
    || Array.isArray(before) !== Array.isArray(after)
    || (Array.isArray(after) && before.length !== after.length)) {
    edits.push([path, after]);
    return;
  }
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key)) edits.push([[...path, key]]);
  }
  for (const key of Object.keys(after)) {
    if (!Object.hasOwn(before, key)) edits.push([[...path, key], after[key]]);
    else collectEdits(before[key], after[key], [...path, key], edits);
  }
}

function compactEvent(entry, bases) {
  const packet = entry.event === 'battlefield.packet';
  const field = packet ? 'battlefield' : 'record';
  const value = entry[field];
  if ((!packet && entry.event !== 'record.updated') || !value || typeof value !== 'object') return null;
  // Keep full maps apart from push fragments. Do not tie the archive to WebSocket session lifetimes.
  const family = packet ? (value.id != null && value.buildingData && value.roleCount > 0 ? 'full' :
    (value.battlefieldKeys || []).join(',')) : String(value.roleCodeId);
  const key = JSON.stringify([field, packet ? entry.battlefieldId ?? value.id ?? entry.sessionId : value.battlefieldId, family]);
  const base = bases.get(key);
  let depth = 0;
  if (base && base.depth < 64) {
    const edits = [];
    collectEdits(base.value, value, [], edits);
    const delta = { base: base.index, edits };
    if (JSON.stringify(delta).length < JSON.stringify(value).length) {
      delete entry[field];
      entry[field + 'Delta'] = delta;
      if (!edits.length) return null; // next reference can point to the same event directly
      depth = base.depth + 1;
    }
  }
  return () => {
    // The cache controls encoder memory only. Eviction starts a new full frame; the export loses no events.
    bases.delete(key);
    bases.set(key, { value, depth, index: entry.index });
    if (bases.size > 96) bases.delete(bases.keys().next().value);
  };
}

// The downloaded JSON stays compact. Programmatic readers can recover every original evidence field.
export function expandSaltTestEvents(events) {
  const frames = new Map();
  return events.map(event => {
    const field = event.event === 'battlefield.packet' ? 'battlefield' : event.event === 'record.updated' ? 'record' : null;
    if (!field) return event;
    const key = field + 'Delta';
    const delta = event[key];
    let entry = event;
    if (delta) {
      const reference = frames.get(delta.base);
      if (!reference || reference.field !== field || delta.base >= event.index) throw new Error('诊断基准事件缺失或顺序不符');
      let value = structuredClone(reference.value);
      for (const [path, ...replacement] of delta.edits) {
        if (!path.length) { value = replacement[0]; continue; }
        let parent = value;
        for (const part of path.slice(0, -1)) {
          if (!parent || !Object.hasOwn(parent, part)) throw new Error('诊断差异路径无效');
          parent = parent[part];
        }
        const name = path.at(-1);
        if (replacement.length) Object.defineProperty(parent, name,
          { value: replacement[0], enumerable: true, configurable: true, writable: true });
        else delete parent[name];
      }
      entry = { ...event, [field]: value };
      delete entry[key];
    }
    if (entry[field] != null) frames.set(event.index, { field, value: entry[field] });
    return entry;
  });
}

export class SaltTestDiagnosticRecorder {
  constructor({ accounts = [], settings = {}, storage = browserStorage, onStatus = () => {},
    now = () => new Date().toISOString() } = {}) {
    this.storage = storage;
    this.onStatus = onStatus;
    this.now = now;
    this.timer = null;
    this.saving = Promise.resolve();
    this.dirty = false;
    this.persistedChunks = 0; // retained only for injected write-only storage
    this.persistedEvents = 0;
    this.bases = new Map();
    this.lastStatusAt = 0;
    this.hasSaved = false;
    this.chunks = [];
    this.tail = [];
    this.tailBytes = 0;
    const startedAt = now();
    this.data = {
      schemaVersion: 3, evidenceEncoding: 'event-index-path-edits-v1', module: 'salt-test', diagnosticVersion: SALT_TEST_DIAGNOSTIC_VERSION,
      evidenceFormat: 'battlefieldDelta / recordDelta 引用同批 base 事件索引。复制其还原后的同名字段，依次执行 edits。[路径, 值] 设置（含 null），[路径] 删除，空 edits 表示与基准相同。',
      patchVersion: PATCH_VERSION, sourceBaseline: SOURCE_BASELINE,
      runId: `salt-test-${startedAt.replace(/[^0-9]/g, '')}-${globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)}`,
      startedAt, finishedAt: null, accounts: diagnosticValue(accounts), legionGroups: {},
      settings: diagnosticValue(settings), retention: { maxBatches: MAX_BATCHES },
      bytes: 0, eventCount: 0, droppedEvents: 0, storageWarning: '', results: null,
    };
  }

  status() { return rowStatus(this.data); }

  notify() {
    try { this.onStatus(this.status()); } catch { /* UI only */ }
  }

  changed() {
    this.dirty = true;
    if (!this.timer) this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, 2000);
  }

  seal() {
    if (!this.tail.length) return;
    this.chunks.push({
      start: this.data.eventCount - this.tail.length, count: this.tail.length,
      body: new Blob([this.tail.join(',\n')]),
    });
    this.tail = [];
    this.tailBytes = 0;
  }

  setLegionGroups(groupsSummary) {
    this.data.legionGroups = diagnosticValue(groupsSummary);
    this.changed();
  }

  record(event, detail = {}) {
    if (this.finished) return;
    try {
      const entry = diagnosticValue({ ...detail, index: this.data.eventCount + this.data.droppedEvents + 1, at: this.now(), event });
      const commitBase = compactEvent(entry, this.bases);
      const line = JSON.stringify(entry);
      const size = encoder.encode(line).byteLength;
      if (this.tail.length && this.tailBytes + size > CHUNK_BYTES) this.seal();
      this.tail.push(line);
      this.tailBytes += size;
      this.data.bytes += size;
      this.data.eventCount++;
      commitBase?.();
    } catch {
      this.data.droppedEvents++;
    }
    if (this.tail.length >= CHUNK_EVENTS || this.tailBytes >= CHUNK_BYTES) this.seal();
    this.changed();
    if (Date.now() - this.lastStatusAt >= 250) {
      this.lastStatusAt = Date.now();
      this.notify();
    }
  }

  scope(context) {
    return { record: (event, detail) => this.record(event, { ...detail, ...context }),
      scope: more => this.scope({ ...context, ...more }) };
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    this.saving = this.saving.then(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      try {
        this.seal();
        const end = this.chunks.length;
        await this.storage.append({ ...this.data, storageWarning: '' },
          this.chunks.slice(this.persistedChunks, end), !this.hasSaved);
        if (this.storage.source) {
          // Drop Blob handles only after the atomic IDB transaction has committed.
          const last = this.chunks[end - 1];
          if (last) this.persistedEvents = last.start + last.count;
          this.chunks.splice(0, end);
        } else {
          this.persistedChunks = end;
        }
        this.hasSaved = true;
        this.data.storageWarning = '';
      } catch {
        this.dirty = true;
        this.data.storageWarning = '本机保存失败或超时。请在关闭或刷新页面前导出 JSON，已采集事件仍可在本页导出。';
      }
      this.notify();
    });
    return this.saving;
  }

  finish(results, legionGroups = null) {
    if (this.finished) return this.flush();
    if (legionGroups) this.data.legionGroups = diagnosticValue(legionGroups);
    this.data.results = diagnosticValue(results);
    this.data.finishedAt = this.now();
    this.record('batch.finished', { results });
    this.finished = true;
    this.bases.clear();
    return this.flush();
  }

  async source() {
    this.seal();
    // Freeze the cut before the first await. Concurrent flushes may move the tail to disk.
    const meta = { ...this.data };
    const chunks = this.chunks.slice();
    const end = this.persistedEvents;
    if (!end) return { meta, chunks };
    const prefix = await this.storage.source(meta.runId, end);
    if (!prefix || !prefix.chunks.length
      || prefix.chunks.at(-1).start + prefix.chunks.at(-1).count !== end) throw new Error('诊断已保存前缀缺失，无法完整导出');
    return { meta, chunks: prefix.chunks.concat(chunks) };
  }

  async snapshot() { return JSON.parse(await jsonBlob(await this.source()).text()); }
}

export function startSaltTestDiagnostic(accounts, settings) {
  if (current) {
    const previous = current;
    memoryRuns.set(previous.data.runId, previous);
    void previous.flush().then(() => {
      if (previous.hasSaved && !previous.dirty) memoryRuns.delete(previous.data.runId);
    });
    while (memoryRuns.size >= MAX_BATCHES) memoryRuns.delete(memoryRuns.keys().next().value);
  }
  current = new SaltTestDiagnosticRecorder({
    accounts, settings,
    onStatus: status => {
      if (status.runId !== current?.data.runId) return;
      for (const listener of listeners) {
        try { listener(status); } catch { /* UI only */ }
      }
    },
  });
  current.record('batch.start', { accounts, settings });
  return current;
}

export const getSaltTestDiagnosticStatus = () => current?.status() || null;
export function subscribeSaltTestDiagnostics(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function listSaltTestDiagnostics() {
  const rows = new Map();
  try {
    for (const row of await browserStorage.list()) rows.set(row.runId, row);
  } catch (error) {
    if (!current) throw error;
  }
  for (const run of memoryRuns.values()) rows.set(run.data.runId, run.status());
  if (current) rows.set(current.data.runId, current.status());
  return [...rows.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, MAX_BATCHES);
}

export async function exportSaltTestDiagnostic(runId) {
  const live = current?.data.runId === runId ? current : memoryRuns.get(runId);
  const source = live ? await live.source() : await browserStorage.source(runId);
  if (!source) throw new Error('未找到该批次盐场测试诊断，请先运行盐场测试');
  const meta = { ...source.meta, exportedAt: new Date().toISOString(),
    captureState: source.meta.finishedAt ? 'finished' : 'unfinished-or-running' };
  return jsonBlob({ meta, chunks: source.chunks });
}

export async function readSaltTestDiagnostic(runId) {
  const run = JSON.parse(await (await exportSaltTestDiagnostic(runId)).text());
  if (run.evidenceEncoding === 'event-index-path-edits-v1') run.events = expandSaltTestEvents(run.events);
  return run;
}

/**
 * 盐场测试战场证据提取：保留完整地图字段、marches、本角色信息，以及脱敏后的其他角色坐标/军团/状态摘要。
 * 不保留其他玩家名称、头像、Token、SID 等敏感信息。
 */
export function saltTestBattlefieldEvidence(battlefield, roleCodeId) {
  if (!battlefield || typeof battlefield !== 'object') return null;
  const result = { battlefieldKeys: Object.keys(battlefield) };
  for (const key of ['id', 'confId', 'legionWarMap', 'mapName', 'type', 'subType', 'state', 'buildingData', 'marches']) {
    if (Object.prototype.hasOwnProperty.call(battlefield, key)) result[key] = battlefield[key];
  }
  const roles = battlefield.roles && typeof battlefield.roles === 'object' ? battlefield.roles : {};
  result.roleCount = Object.keys(roles).length;
  result.rolePresent = Object.prototype.hasOwnProperty.call(roles, String(roleCodeId));
  if (result.rolePresent) result.self = roles[String(roleCodeId)];
  // 仅保留用于验证据点驻守归属的脱敏摘要（不含昵称、头像、凭据）
  result.roleOccupancySummary = Object.entries(roles).map(([codeId, role]) => ({
    roleCodeId: String(codeId),
    legionID: role?.legionID ?? null,
    state: role?.state ?? null,
    position: role?.position ?? null,
  }));
  for (const field of ['legions', 'legionInfo']) {
    if (!battlefield[field] || typeof battlefield[field] !== 'object') continue;
    result[field] = Object.fromEntries(
      Object.entries(battlefield[field]).map(([id, legion]) => [
        id,
        legion == null ? null : Object.fromEntries(
          ['id', 'strongholdId', 'buildings']
            .filter(key => Object.prototype.hasOwnProperty.call(legion, key))
            .map(key => [key, legion[key]]),
        ),
      ]),
    );
  }
  return result;
}

export function explainSaltTestNavigation(role, buildings, excluded = [], metadata = {}) {
  try {
    return saltTestNavigationPlan(role, buildings, excluded, metadata);
  } catch (error) {
    return { error: error?.message || String(error) };
  }
}
