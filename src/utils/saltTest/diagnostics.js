import { openDB } from 'idb';
import { diagnosticValue } from '../saltField/diagnostics.js';
import { saltTestNavigationPlan } from './model.js';

export const SALT_TEST_DIAGNOSTIC_VERSION = 'SALT_TEST_V4_20261127';
const SOURCE_BASELINE = '1ecd74d9343bcd155b217ae439664ac1d3ba47ca';
const DB_NAME = 'xyzw-salt-test-diagnostics-v1';
const MAX_BATCHES = 5;
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_EVENTS = 30000;

const listeners = new Set();
let current = null;
let database = null;

async function db() {
  if (!database) {
    database = openDB(DB_NAME, 1, {
      upgrade(instance) {
        instance.createObjectStore('runs', { keyPath: 'runId' });
      },
    }).catch(error => {
      database = null;
      throw error;
    });
  }
  return database;
}

const bounded = promise => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('盐场测试诊断存储响应超时')), 8000);
  Promise.resolve(promise).then(
    value => { clearTimeout(timer); resolve(value); },
    error => { clearTimeout(timer); reject(error); },
  );
});

const browserStorage = {
  async save(run) {
    const instance = await db();
    await instance.put('runs', run);
    const runs = await instance.getAll('runs');
    runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    for (const old of runs.slice(MAX_BATCHES)) await instance.delete('runs', old.runId);
  },
  async list() {
    return (await (await db()).getAll('runs')).map(({ events, ...meta }) => ({
      ...meta,
      eventCount: events.length,
      accountCount: meta.accounts.length,
    }));
  },
  async read(id) {
    return (await db()).get('runs', id);
  },
};

export class SaltTestDiagnosticRecorder {
  constructor({
    accounts = [],
    settings = {},
    storage = browserStorage,
    onStatus = () => {},
    maxBytes = MAX_BYTES,
    maxEvents = MAX_EVENTS,
    now = () => new Date().toISOString(),
  } = {}) {
    this.storage = storage;
    this.onStatus = onStatus;
    this.now = now;
    this.maxBytes = maxBytes;
    this.maxEvents = maxEvents;
    this.timer = null;
    this.saving = Promise.resolve();
    this.dirty = false;
    const startedAt = now();
    this.data = {
      schemaVersion: 1,
      module: 'salt-test',
      diagnosticVersion: SALT_TEST_DIAGNOSTIC_VERSION,
      sourceBaseline: SOURCE_BASELINE,
      runId: `salt-test-${startedAt.replace(/[^0-9]/g, '')}-${globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)}`,
      startedAt,
      finishedAt: null,
      accounts: diagnosticValue(accounts),
      legionGroups: {},
      settings: diagnosticValue(settings),
      retention: { maxBatches: MAX_BATCHES, maxBytes, maxEvents },
      bytes: 0,
      droppedEvents: 0,
      storageWarning: '',
      events: [],
      results: null,
    };
  }

  status() {
    const { runId, startedAt, finishedAt, bytes, droppedEvents, storageWarning } = this.data;
    return {
      runId,
      startedAt,
      finishedAt,
      bytes,
      droppedEvents,
      storageWarning,
      eventCount: this.data.events.length,
      accountCount: this.data.accounts.length,
    };
  }

  notify() {
    try { this.onStatus(this.status()); } catch { /* 诊断不影响主流程 */ }
  }

  setLegionGroups(groupsSummary) {
    this.data.legionGroups = diagnosticValue(groupsSummary);
    this.dirty = true;
  }

  record(event, detail = {}) {
    try {
      const entry = diagnosticValue({
        index: this.data.events.length + this.data.droppedEvents + 1,
        at: this.now(),
        event,
        ...detail,
      });
      const size = new TextEncoder().encode(JSON.stringify(entry)).byteLength;
      if (this.data.events.length >= this.maxEvents || this.data.bytes + size > this.maxBytes) {
        this.data.droppedEvents++;
      } else {
        this.data.events.push(entry);
        this.data.bytes += size;
      }
      this.dirty = true;
      if (!this.timer) this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, 2000);
      this.notify();
    } catch {
      this.data.storageWarning = '盐场测试诊断序列化失败；业务继续，请导出已记录部分';
      this.notify();
    }
  }

  scope(context) {
    return {
      record: (event, detail) => this.record(event, { ...detail, ...context }),
      scope: more => this.scope({ ...context, ...more }),
    };
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    this.saving = this.saving.then(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      try {
        await bounded(this.storage.save(JSON.parse(JSON.stringify(this.data))));
      } catch {
        this.data.storageWarning = '本机保存失败或超时；请立即导出JSON，刷新可能丢失未保存记录';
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
    void this.flush();
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.data));
  }
}

export function startSaltTestDiagnostic(accounts, settings) {
  if (current) void current.flush();
  current = new SaltTestDiagnosticRecorder({
    accounts,
    settings,
    onStatus: status => {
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
  const stored = await bounded(browserStorage.list());
  const rows = stored.filter(row => row.runId !== current?.data.runId);
  if (current) rows.push(current.status());
  return rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export async function readSaltTestDiagnostic(runId) {
  const run = current?.data.runId === runId ? current.snapshot() : await bounded(browserStorage.read(runId));
  if (!run) throw new Error('未找到该批次盐场测试诊断，请先运行盐场测试');
  return {
    ...run,
    exportedAt: new Date().toISOString(),
    captureState: run.finishedAt ? 'finished' : 'unfinished-or-running',
  };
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
