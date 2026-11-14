import { removeRetiredTasks } from "../src/utils/batch/retiredActivities.js";
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {createTokenBinAccess,exportTokenRecords,importTokenRecords,resolveTokenRefreshSource,remapTokenIds,encodeConfigBin} from '../src/utils/tokenRefreshSource.js';
const buffer = () => Uint8Array.from([0,1,2,127,128,255]).buffer;
function database() {
 const rows=new Map(), access={read:async id=>rows.get(id)||null,write:async(id,data)=>{rows.set(id,data)},remove:async id=>{rows.delete(id)}};
 return {rows,access};
}
const token=(id='a',importMethod='bin')=>({id,name:'账号'+id,token:'fixture-'+id,importMethod});
test('BIN export/import on a fresh device restores bytes, source and repeat import keeps IDs',async()=>{
 const original=database();original.rows.set('a',buffer());
 const exported=await exportTokenRecords([token()],original.access,true);assert.equal(exported.included,1);
 const target=database();const r=await importTokenRecords(exported.records,[],target.access);
 assert.equal(r.tokens[0].importMethod,'bin');assert.deepEqual(target.rows.get('a'),buffer());
 assert.equal((await resolveTokenRefreshSource(r.tokens[0],target.access.read,r.tokens)).method,'bin');
 const repeat=await importTokenRecords(exported.records,r.tokens,target.access);assert.equal(repeat.added,0);assert.equal(repeat.repaired,0);assert.equal(repeat.restoredBins,0);
 const noBin=await exportTokenRecords([token()],original.access,false);assert.equal(noBin.records[0].binBase64,undefined);
});
test('old 1.1 configs repair existing import source, retain current credentials and report missing BIN',async()=>{
 const db=database(),original={...token('a','import'),token:'current',remark:'keep'};
 const r=await importTokenRecords([{...token(),binBase64:encodeConfigBin(buffer())}],[original],db.access);
 assert.equal(r.repaired,1);assert.equal(r.tokens[0].id,'a');assert.equal(r.tokens[0].token,'current');assert.equal(r.tokens[0].remark,'keep');assert.equal(original.importMethod,'import');
 const missing=await importTokenRecords([token('b')],[],db.access);assert.equal(missing.missing,1);
 const url=await importTokenRecords([{...token('u','url'),sourceUrl:'https://example.invalid/token'}],[token('u','import')],{read:()=>assert.fail('URL does not require BIN')});
 assert.equal(url.tokens[0].importMethod,'url');
});
test('token matches with different IDs remap task/group/settings references; conflicting identities reject',async()=>{
 const db=database(),existing={...token('local'),token:'same'};
 const r=await importTokenRecords([{...token('incoming'),token:'same',binBase64:encodeConfigBin(buffer())}],[existing],db.access);
 assert.deepEqual(remapTokenIds(['incoming','local'],r.idMap),['local']);assert.equal(r.tokens[0].id,'local');assert.ok(db.rows.has('local'));assert.ok(!db.rows.has('incoming'));
 await assert.rejects(importTokenRecords([{...token('x'),token:'same'}],[existing,token('x')],db.access),/冲突/);
});
test('malformed later BIN is rejected before writes; storage failure rolls back newly inserted BIN',async()=>{
 const db=database(),a={...token('a'),binBase64:encodeConfigBin(buffer())},b={...token('b'),binBase64:'not base64'};
 await assert.rejects(importTokenRecords([a,b],[],db.access),/编码/);assert.equal(db.rows.size,0);
 b.binBase64=a.binBase64;const oldWrite=db.access.write;db.access.write=async(id,data)=>{await oldWrite(id,data);if(id==='b')throw new Error('disk full')};
 await assert.rejects(importTokenRecords([a,b],[],db.access),/已撤回/);assert.equal(db.rows.size,0);
});
test('ambiguous name-based originals are never reused; existing BIN is not overwritten by old backup',async()=>{
 const db=database();db.rows.set('same name',buffer());const records=[{...token('a','import'),name:'same name'},{...token('b','import'),name:'same name'}];
 assert.equal((await resolveTokenRefreshSource(records[0],db.access.read,records)).method,null);
 const r=await importTokenRecords(records,[],db.access);assert.equal(r.missing,2);assert.equal(r.restoredBins,0);
 const current=buffer();db.rows.set('a',current);
 await importTokenRecords([{...token(),binBase64:encodeConfigBin(Uint8Array.of(9).buffer)}],[token()],db.access);assert.deepEqual(db.rows.get('a'),current);
});
test('storage adapter waits for initialization and reports failed writes',async()=>{
 const db={isReady:{value:false},error:{value:null},getArrayBuffer:async()=>buffer(),storeArrayBuffer:async()=>false};
 setTimeout(()=>{db.isReady.value=true},1);const access=createTokenBinAccess(db);assert.deepEqual(await access.read('a'),buffer());await assert.rejects(access.write('a',buffer()),/读写失败/);
});

test('actual Vue import/export handlers round trip BIN and preserve existing bindings',async()=>{
 const source=readFileSync(new URL('../src/views/BatchDailyTasks.vue',import.meta.url),'utf8');
 const code=source.slice(source.indexOf('const includeConfigBin ='),source.indexOf('// Scheduled Tasks Countdown'));
 const db=database();db.rows.set('a',buffer());let blob,readFinished;
 const logs=[],savedSettings=new Map();
 const gameTokens={value:[token()]},scheduledTasks={value:[{id:'task',selectedTokens:['a']}]},groups={value:[{id:'group',name:'G',tokenIds:['a']}]};
 const settings=new Proxy({dreamPurchaseList:[],dreamPurchaseManualEnabled:false,dreamPurchaseBlackMarketEnabled:false},{get:(t,k)=>t[k]});
 const api={removeRetiredTasks,ref:v=>({value:v}),tokens:gameTokens,gameTokens,scheduledTasks,tokenGroups:groups,batchSettings:settings,autoConfig:{value:{batches:{A:{groupId:'group'}}}},
  createTokenBinAccess:()=>db.access,useIndexedDB:()=>({}),exportTokenRecords,importTokenRecords,remapTokenIds,
  localStorage:{getItem:key=>key==='daily-settings:a'?'{}':null,setItem:(k,v)=>savedSettings.set(k,v)},
  message:Object.fromEntries(['success','warning','error'].map(k=>[k,s=>logs.push([k,s])])),
  Blob,URL:{createObjectURL:b=>{blob=b;return 'blob:fixture'},revokeObjectURL(){}},document:{createElement:()=>({click(){}}),body:{appendChild(){},removeChild(){}}},
  FileReader:class{readAsText(s){readFinished=this.onload({target:{result:s}})}},saveScheduledTasks(){},saveAutoConfig(){},normalizeExtrasSettings(){},saveBatchSettings(){}};
 const handlers=new Function(...Object.keys(api),code+';return {exportConfig,importConfig};')(...Object.values(api));
 await handlers.exportConfig();const exported=JSON.parse(await blob.text());assert.equal(exported.version,'1.2');assert.ok(exported.tokens[0].binBase64);
 // Existing account has different ID but identical token: imported references must use local ID.
 gameTokens.value=[{...token('local','import'),token:'fixture-a'}];scheduledTasks.value=[];groups.value=[];db.rows.clear();
 await handlers.importConfig({file:{file:JSON.stringify(exported)}});await readFinished;
 assert.equal(gameTokens.value[0].id,'local');assert.equal(gameTokens.value[0].importMethod,'bin');assert.ok(db.rows.has('local'));
 assert.deepEqual(scheduledTasks.value[0].selectedTokens,['local']);assert.deepEqual(groups.value[0].tokenIds,['local']);assert.ok(savedSettings.has('daily-settings:local'));
 // Repair old imported references without replacing user-edited task or group settings.
 scheduledTasks.value[0].selectedTokens=['a'];scheduledTasks.value[0].name='keep';groups.value[0].tokenIds=['a'];groups.value[0].name='keep group';
 await handlers.importConfig({file:{file:JSON.stringify(exported)}});await readFinished;
 assert.deepEqual(scheduledTasks.value[0].selectedTokens,['local']);assert.equal(scheduledTasks.value[0].name,'keep');
 assert.deepEqual(groups.value[0].tokenIds,['local']);assert.equal(groups.value[0].name,'keep group');
 assert.ok(!logs.some(([type])=>type==='error'),JSON.stringify(logs));
});
