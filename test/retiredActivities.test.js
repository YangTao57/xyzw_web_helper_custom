import { createScheduleBook } from '../src/utils/batch/scheduleClaim.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import { removeRetiredTasks, normalizeTowerTasks, normalizeSavedTowerTasks, updateTowerSelection } from '../src/utils/batch/retiredActivities.js';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
test('历史混合定时保留其他步骤，纯宝库/车辆任务禁用；迁移幂等、不改历史输入',()=>{
 const old={id:1,enabled:true,selectedTasks:['batchbaoku13','startBatch','batchbaoku45','batchmengjing','batchSmartSendCar','batchClaimCars'],selectedTokens:['A']};
 const migrated=removeRetiredTasks(old);assert.deepEqual(migrated.selectedTasks,['startBatch','batchmengjing']);assert.equal(migrated.enabled,true);assert.equal(old.selectedTasks.length,6);assert.deepEqual(removeRetiredTasks(migrated),migrated);
 assert.equal(removeRetiredTasks({...old,selectedTasks:['batchbaoku45']}).enabled,false);
 assert.equal(removeRetiredTasks({...old,selectedTasks:['batchSmartSendCar','batchClaimCars']}).enabled,false);
 assert.deepEqual(removeRetiredTasks({...old,enabled:false}).enabled,false);
});
test('加载旧定时配置时落盘清理，导入也调用迁移；不存在宝库入口、执行器或专用协议',async()=>{
 const vue=read('src/views/BatchDailyTasks.vue');let saved=JSON.stringify([{id:1,enabled:true,selectedTasks:['batchbaoku13']},{id:2,enabled:true,selectedTasks:['startBatch','batchbaoku45']}]);
 const body=vue.match(/const loadScheduledTasks = \(migrate = false\) => \{([\s\S]*?)\n\};/)[0];
 const load=async (storage,ref)=>{
   const book=createScheduleBook({localStorage:storage,navigator:{locks:{request:(k,opts,action)=>action()}}});
   await new Function('scheduleBook','scheduledTasks','console',`let scheduleRevision,schedulesDisposed=false;\n${body}\nreturn loadScheduledTasks(true)`)(book,ref,{warn(){}});
 };
 const before=saved,ref={value:[]};
 await load({getItem:()=>saved,setItem:(k,v)=>{saved=v}},ref);
 assert.equal(ref.value[0].enabled,false);assert.deepEqual(JSON.parse(saved)[1].selectedTasks,['startBatch']);
 const memory={value:[]};await load({getItem:()=>before,setItem:()=>{throw Error('quota');}},memory);
 assert.equal(memory.value.length,2);assert.deepEqual(memory.value[1].selectedTasks,['startBatch']);
 assert.match(vue,/importData\.scheduledTasks\.map\(removeRetiredTasks\)/);
 for(const file of ['src/views/BatchDailyTasks.vue','src/utils/batch/constants.js','src/utils/batch/tasksDungeon.js','src/utils/batch/connectionManager.js','src/components/GameStatus.vue','src/stores/events/tower.ts','src/stores/tokenStore.ts','src/utils/xyzwWebSocket.js','src/utils/xyzwLegionWarWebSocket.js']) assert.doesNotMatch(read(file),/baoku|bosstower|宝库/i,file);
 assert.equal(existsSync(new URL('../src/components/Tower/BossTower.vue',import.meta.url)),false);
 assert.match(read('src/utils/xyzwWebSocket.js'),/fight_starttower/);assert.match(read('src/utils/batch/tasksDungeon.js'),/batchmengjing/);
 assert.doesNotMatch(vue,/batchSmartSendCar|batchClaimCars/);
 assert.doesNotMatch(read('src/utils/batch/constants.js'),/batchSmartSendCar|batchClaimCars/);
 assert.doesNotMatch(read('src/utils/batch/index.js'),/tasksCar|carUtils/);
 assert.equal(existsSync(new URL('../src/utils/batch/tasksCar.js',import.meta.url)),false);
 assert.equal(existsSync(new URL('../src/utils/batch/carUtils.js',import.meta.url)),false);
});

const combo = 'batchWeirdTowerIntegrated';
const steps = ['batchClaimFreeEnergy', 'batchUseItems', 'batchMergeItems'];
test('旧任务与导入的怪异塔重复项优先综合，保留爬塔、其他项顺序和重复次数', () => {
  const old = { enabled:true, selectedTasks:['startBatch', ...steps, 'climbWeirdTower', combo, combo, 'startBatch'] };
  const result = removeRetiredTasks(old);
  assert.deepEqual(result.selectedTasks, ['startBatch','climbWeirdTower',combo,'startBatch']);
  assert.equal(removeRetiredTasks(result),result);
  assert.equal(old.selectedTasks.length,8);
  assert.deepEqual(normalizeTowerTasks([...steps,steps[0]]),steps);
});
test('手动选择怪异塔时后选的生效，全选只含综合与爬塔', () => {
  const vue = read('src/views/BatchDailyTasks.vue');
  const taskForm = {selectedTasks:[]};
  const build = new Function('taskForm','normalizeTowerTasks','updateTowerSelection','availableTasks',
    vue.slice(vue.indexOf('const updateSelectedTasks ='),vue.indexOf('// Deselect all tasks'))+
    ';return { updateSelectedTasks, selectAllTasks };');
  const {updateSelectedTasks:select,selectAllTasks:all} = build(taskForm,normalizeTowerTasks,updateTowerSelection,
    [...steps,'climbWeirdTower',combo,'batchSaltTest'].map(value=>({value})));
  all();
  assert.deepEqual(taskForm.selectedTasks,['climbWeirdTower',combo,'batchSaltTest']);
  for(const step of steps) {
    select([...taskForm.selectedTasks,step]);
    assert.deepEqual(taskForm.selectedTasks,['climbWeirdTower','batchSaltTest',step]);
    select([...taskForm.selectedTasks,combo]);
    assert.deepEqual(taskForm.selectedTasks,['climbWeirdTower','batchSaltTest',combo]);
  }
});
test('现有和导入的混排盐场计划不因怪异塔自动精简而改变时序', () => {
  for(const salt of ['batchSaltOnce','batchSaltTest']) {
    const task = {enabled:true, selectedTasks:[steps[0],salt,combo,...steps],selectedTokens:['A','B']};
    assert.equal(removeRetiredTasks(task),task);
    const edited = [...task.selectedTasks,'startBatch'];
    assert.equal(updateTowerSelection(edited,task.selectedTasks),edited);
    assert.deepEqual(normalizeSavedTowerTasks(task.selectedTasks),task.selectedTasks);
  }
});
