import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse, compileScript, compileTemplate } from 'vue/compiler-sfc';
import { createRecordStore as createSaltOnceStore } from '../src/utils/saltField/model.js';
import { SaltOnceRunner, runSaltBatch } from '../src/utils/saltField/runner.js';
import { createSaltTestRecordStore, SALT_TEST_STORAGE_KEY } from '../src/utils/saltTest/model.js';
import { SaltTestRunner, runSaltTestBatch } from '../src/utils/saltTest/runner.js';

function memoryStorage() {
  const data = new Map();
  return {
    getItem: k => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    raw: data,
  };
}

test('盐场参与一次与盐场测试使用完全独立的 localStorage 命名空间，互不覆盖', () => {
  const storage = memoryStorage();
  const onceStore = createSaltOnceStore(storage);
  const testStore = createSaltTestRecordStore(storage, { disableIndexedDb: true });

  onceStore.save({
    tokenId: 'A',
    battlefieldId: 'bf1',
    roleCodeId: 'role-1',
    state: 'completed',
    attempts: 1,
    excluded: [],
  });

  testStore.save({
    tokenId: 'A',
    battlefieldId: 'bf1',
    roleCodeId: 'role-1',
    state: 'attacking',
    attempts: 1,
    attackRound: 3,
    attackHistory: [],
  });

  assert.equal(storage.raw.has('xyzw_salt_once_v1'), true);
  assert.equal(storage.raw.has(SALT_TEST_STORAGE_KEY), true);
  assert.equal(onceStore.get('bf1', 'role-1').state, 'completed');
  assert.equal(testStore.get('bf1', 'role-1').state, 'attacking');
  assert.equal(testStore.get('bf1', 'role-1').attackRound, 3);
});

test('原 SaltOnceRunner/runSaltBatch 与新 SaltTestRunner/runSaltTestBatch 完全独立导出', () => {
  assert.equal(typeof SaltOnceRunner, 'function');
  assert.equal(typeof runSaltBatch, 'function');
  assert.equal(typeof SaltTestRunner, 'function');
  assert.equal(typeof runSaltTestBatch, 'function');
  assert.notEqual(SaltOnceRunner, SaltTestRunner);
  assert.notEqual(runSaltBatch, runSaltTestBatch);

  const batchIndex = readFileSync(new URL('../src/utils/batch/index.js', import.meta.url), 'utf8');
  assert.match(batchIndex, /export \{ createTasksSaltOnce \} from '\.\/tasksSaltOnce\.js';/);
  assert.match(batchIndex, /export \{ createTasksSaltTest \} from '\.\/tasksSaltTest\.js';/);

  const saltTestTask = readFileSync(new URL('../src/utils/batch/tasksSaltTest.js', import.meta.url), 'utf8');
  assert.match(saltTestTask, /xyzw-salt-test-batch-v1/);
  assert.match(saltTestTask, /xyzw-salt-once-batch-v1/);
});

test('BatchDailyTasks.vue 同时保留原盐场参与一次入口与新增独立盐场测试入口，且两个 SFC 编译通过', () => {
  for (const rel of ['src/views/BatchDailyTasks.vue', 'src/components/Batch/SaltTestDiagnosticsPanel.vue']) {
    const source = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
    const { descriptor, errors } = parse(source, { filename: rel });
    assert.deepEqual(errors, [], `${rel} SFC parse errors`);
    const script = compileScript(descriptor, { id: rel });
    const tpl = compileTemplate({
      source: descriptor.template.content,
      filename: rel,
      id: rel,
      compilerOptions: { bindingMetadata: script.bindings },
    });
    assert.deepEqual(tpl.errors, [], `${rel} template compile errors`);
  }

  const batchVue = readFileSync(new URL('../src/views/BatchDailyTasks.vue', import.meta.url), 'utf8');
  assert.match(batchVue, /@click="batchSaltOnce"[\s\S]*?>盐场参与一次</);
  assert.match(batchVue, /@click="batchSaltTest"[\s\S]*?>盐场测试</);
  assert.match(batchVue, /<SaltDiagnosticsPanel \/>/);
  assert.match(batchVue, /<SaltTestDiagnosticsPanel \/>/);
});

test('自建定时任务列表、副本分组与执行映射同时包含原盐场参与一次与新增盐场测试', async () => {
  const { availableTasks } = await import('../src/utils/batch/constants.js');
  assert.ok(availableTasks.some(item => item.value === 'batchSaltOnce' && item.label === '盐场参与一次'));
  assert.ok(availableTasks.some(item => item.value === 'batchSaltTest' && item.label === '盐场测试'));

  const batchVue = readFileSync(new URL('../src/views/BatchDailyTasks.vue', import.meta.url), 'utf8');
  assert.match(batchVue, /"batchSaltTest", \/\/ SALT_TEST_SCHEDULE_V1/);
  assert.match(batchVue, /batchSaltTest: \(\) => batchSaltTest\(\{ tokenStatusRef: scopedTokenStatus \}\),/);
  assert.match(batchVue, /batchSaltOnce,\r?\n\s+batchSaltTest,/);
});
