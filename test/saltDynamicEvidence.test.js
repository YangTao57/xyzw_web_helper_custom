import test from 'node:test';
import assert from 'node:assert/strict';
import { navigationMap, navigationEvidence, nearestTarget, targetLegal, createRecordStore, mergeBattlefield } from '../src/utils/saltField/model.js';
import { sanitizeSaltDebugValue } from '../src/utils/saltField/debug.js';
import { SaltOnceRunner, runSaltBatch } from '../src/utils/saltField/runner.js';

const role = { state: 'idle', position: { x: 13, y: 23 }, legionID: 77, aB: 0, d: 0 };
const home = { '13_23': { type: 4, belongsLegionId: 77 } };
test('October 24 static-road candidates do not authorize writes without dynamic evidence', () => {
  const map = navigationMap(role, home);
  for (const id of ['12_23', '14_24']) {
    assert.equal(map[id].source, 'static-only');
    assert.equal(map[id].belongsLegionId, null);
    assert.equal(targetLegal(map[id], 77), false);
  }
  assert.throws(() => nearestTarget(role, home), e => e.code === 'SALT_NO_TARGET');
});
test('live road with missing/null/invalid ownership is never assumed neutral', () => {
  for (const owner of [undefined, null, '', {}, 'NaN']) {
    const buildings = { ...home, '12_23': { type: 9, belongsLegionId: owner } };
    assert.throws(() => nearestTarget(role, buildings), e => e.code === 'SALT_NO_TARGET');
  }
  assert.equal(nearestTarget(role, { ...home, '12_23': { type: 9, belongsLegionId: -1 } }).buildingId, '12_23');
});
test('unknown static bridge cannot expose a distant live target', () => {
  assert.throws(() => nearestTarget(role, { ...home, '11_23': { type: 9, belongsLegionId: -1 } }),
    e => e.code === 'SALT_NO_TARGET');
});
test('map identity and six raw neighbor fields survive debug depth limits', () => {
  const snapshot = { roles: {}, buildingData: {}, marches: {} };
  mergeBattlefield(snapshot, { confId: 57, legionWarMap: 13, mapName: 'legionWarMap', type: 15,
    buildingData: { ...home, '12_23': { id: '12_23', type: 9 }, '14_24': null } });
  mergeBattlefield(snapshot, { roles: { self: role } });
  const evidence = sanitizeSaltDebugValue({ event: 'navigation.evidence',
    ...navigationEvidence(role, snapshot.buildingData, snapshot, ['12_23']) });
  assert.equal(evidence.legionWarMap, 13); assert.equal(evidence.confId, 57);
  assert.equal(evidence.neighbors.length, 6);
  const live = evidence.neighbors.find(t => t.id === '12_23');
  assert.equal(live.rawOwner, '[缺失]'); assert.equal(live.rawType, 9);
  assert.equal(live.present, true); assert.equal(live.excluded, true);
  assert.equal(evidence.neighbors.find(t => t.id === '14_24').deleted, true);
});

function scenario({ buildings = home, failure, initial } = {}) {
  const data = new Map(), records = createRecordStore({ getItem: k => data.get(k) || null, setItem: (k, v) => data.set(k, v) });
  if (initial) records.save(initial);
  let time = 1;
  const sent = [], updates = [], signal = new AbortController().signal;
  const session = { battlefieldId: 'bf', roleCodeId: 'self', role,
    snapshot: { buildingData: buildings }, refresh: async () => role, close() {},
    send: async (cmd, params) => { sent.push({ cmd, params }); if (cmd === 'war_startmarch' && failure) throw failure; } };
  const make = () => new SaltOnceRunner({ tokenId: 'offline', signal, records, connect: async () => session,
    now: () => time, sleep: async ms => { time += Math.max(0, ms); }, onUpdate: r => updates.push(r) });
  return { make, sent, signal, updates };
}
test('sparse map performs no march or attack and reports only this round without new submissions', async () => {
  const h = scenario(), r = h.make(); await runSaltBatch([r], h.signal);
  assert.equal(h.sent.some(e => ['war_startmarch', 'war_startattackbuilding'].includes(e.cmd)), false);
  assert.equal(r.record.state, 'failed'); assert.equal(r.record.target, null);
  assert.match(r.record.error, /本轮未提交新行军/);
  assert.equal(r.record.navigationDiagnostic.neighbors.length, 6);
});
test('explicit rejection clears active target while retaining exact request history across restart', async () => {
  const h = scenario({ buildings: { ...home, '12_23': { type: 9, belongsLegionId: -1 } },
    failure: Object.assign(new Error('服务器拒绝'), { serverRejected: true, code: 200020,
      serverResponse: { resp: 7, seq: 22, code: 200020 } }) });
  const r = h.make(); await runSaltBatch([r], h.signal);
  assert.equal(h.sent.filter(e => e.cmd === 'war_startmarch').length, 1);
  assert.equal(r.record.target, null); assert.equal(r.record.marchIntentAt, null);
  assert.equal(r.record.marchAccepted, false);
  assert.equal(r.record.marchRejections[0].target.buildingId, '12_23');
  assert.equal(r.record.marchRejections[0].response.resp, 7);
  assert.match(r.record.error, /此前已拒绝：12_23\(错误码200020\)/);
  assert.equal(h.updates.some(u => u.state === 'marching'), false);
  const count = h.sent.length; await runSaltBatch([h.make()], h.signal); assert.equal(h.sent.length, count);
});
test('ambiguous march failure retains intent and cannot send a second march', async () => {
  const h = scenario({ buildings: { ...home, '12_23': { type: 9, belongsLegionId: -1 } }, failure: new Error('timeout') });
  const r = h.make(); await runSaltBatch([r], h.signal);
  assert.equal(h.sent.filter(e => e.cmd === 'war_startmarch').length, 1);
  assert.ok(r.record.marchIntentAt); assert.equal(r.record.target.buildingId, '12_23');
  assert.equal(r.record.marchRejections, undefined);
});
test('version 2 exhausted rejection records are not automatically rearmed by version 3', async () => {
  const h = scenario({ initial: { tokenId: 'offline', battlefieldId: 'bf', roleCodeId: 'self',
    navigationVersion: 2, state: 'failed', attempts: 3, excluded: ['12_23', '14_24'],
    teamReady: true, teamApplied: true, target: { x: 14, y: 24, buildingId: '14_24' },
    error: '没有找到可达的非己方地块；未发送行军/攻击' } });
  const r = h.make(); await runSaltBatch([r], h.signal);
  assert.equal(h.sent.length, 0); assert.equal(r.record.attempts, 3);
});
