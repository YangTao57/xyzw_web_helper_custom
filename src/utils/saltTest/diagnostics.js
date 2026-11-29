import { openDB } from 'idb';
import { diagnosticValue } from '../saltField/diagnostics.js';
import { saltTestNavigationPlan } from './model.js';

export const SALT_TEST_DIAGNOSTIC_VERSION = 'SALT_TEST_V6_20261128';
const SOURCE_BASELINE = 'eb7b4c12f04ee670e2adfd17d7b3688417508aca';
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
  async source(id) {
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
    const chunks = await tx.objectStore('eventChunks').getAll(chunkRange(id));
    let count = 0;
    for (const chunk of chunks) {
      if (chunk.start !== count || chunk.count < 1 || !(chunk.body instanceof Blob)) {
        throw new Error('诊断事件分块不连续，请保留本机记录');
      }
      count += chunk.count;
    }
    if (count !== run.eventCount) throw new Error('诊断事件条数与已保存批次不符，请保留本机记录');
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

export class SaltTestDiagnosticRecorder {
  constructor({ accounts = [], settings = {}, storage = browserStorage, onStatus = () => {},
    now = () => new Date().toISOString() } = {}) {
    this.storage = storage;
    this.onStatus = onStatus;
    this.now = now;
    this.timer = null;
    this.saving = Promise.resolve();
    this.dirty = false;
    this.persistedChunks = 0;
    this.hasSaved = false;
    this.chunks = [];
    this.tail = [];
    this.tailBytes = 0;
    const startedAt = now();
    this.data = {
      schemaVersion: 2, module: 'salt-test', diagnosticVersion: SALT_TEST_DIAGNOSTIC_VERSION,
      sourceBaseline: SOURCE_BASELINE,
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
    try {
      const entry = diagnosticValue({ ...detail, index: this.data.eventCount + this.data.droppedEvents + 1, at: this.now(), event });
      const line = JSON.stringify(entry);
      const size = encoder.encode(line).byteLength;
      if (this.tail.length && this.tailBytes + size > CHUNK_BYTES) this.seal();
      this.tail.push(line);
      this.tailBytes += size;
      this.data.bytes += size;
      this.data.eventCount++;
    } catch {
      this.data.droppedEvents++;
    }
    if (this.tail.length >= CHUNK_EVENTS || this.tailBytes >= CHUNK_BYTES) this.seal();
    this.changed();
    this.notify();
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
        this.persistedChunks = end;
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
    if (legionGroups) this.data.legionGroups = diagnosticValue(legionGroups);
    this.data.results = diagnosticValue(results);
    this.data.finishedAt = this.now();
    this.record('batch.finished', { results });
    return this.flush();
  }

  source() {
    this.seal();
    return { meta: { ...this.data }, chunks: this.chunks.slice() };
  }

  async snapshot() { return JSON.parse(await jsonBlob(this.source()).text()); }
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
  const source = live ? live.source() : await browserStorage.source(runId);
  if (!source) throw new Error('未找到该批次盐场测试诊断，请先运行盐场测试');
  const meta = { ...source.meta, exportedAt: new Date().toISOString(),
    captureState: source.meta.finishedAt ? 'finished' : 'unfinished-or-running' };
  return jsonBlob({ meta, chunks: source.chunks });
}

export async function readSaltTestDiagnostic(runId) {
  return JSON.parse(await (await exportSaltTestDiagnostic(runId)).text());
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
  result.roleOccupancySummary = Object.entries(roles).slice(0, 500).map(([codeId, role]) => ({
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
