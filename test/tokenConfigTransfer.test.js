import { BIN_ARCHIVE, exportBinArchive, importBinArchive } from "../src/utils/binConfigArchive.js";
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
 const code=source.slice(source.indexOf('const showConfigExport ='),source.indexOf('// Scheduled Tasks Countdown'));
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

test('pure BIN archive contains only file metadata and bytes; missing or ambiguous originals block the download', async () => {
  const db = database();
  db.rows.set('a', buffer());
  const accounts = [token(), { ...token('b'), name: 'old' }, { ...token('c'), name: 'old' }];
  db.rows.set('old', buffer());
  const archive = await exportBinArchive([accounts[0]], accounts, db.access);
  assert.deepEqual(Object.keys(archive).sort(), ['files', 'format', 'version']);
  assert.deepEqual(archive.files, [{ id: 'a', name: '账号a', binBase64: encodeConfigBin(buffer()) }]);
  await assert.rejects(exportBinArchive([accounts[1]], accounts, db.access), /缺少原始 BIN/);
  assert.equal((await exportTokenRecords([accounts[1]], db.access, true, accounts)).included, 0);
});

test('fresh device authenticates each unique BIN once, repeat and alias imports preserve local IDs and credentials', async () => {
  const db = database();
  const a = { id: 'a', name: 'one', binBase64: encodeConfigBin(buffer()) };
  const archive = { format: BIN_ARCHIVE, version: 1, files: [a, { ...a, id: 'other' }, a] };
  let calls = 0;
  const first = await importBinArchive(archive, [], db.access, async bytes => {
    calls++;
    assert.deepEqual(bytes, buffer());
    return 'fresh';
  });
  assert.equal(calls, 1);
  assert.equal(first.added, 1);
  assert.equal(first.duplicates, 2);
  assert.deepEqual(db.rows.get('a'), buffer());
  const repeat = await importBinArchive({ ...archive, files: [{ ...a, id: 'different' }] },
    first.tokens, db.access, () => assert.fail('repeat must not authenticate'));
  assert.equal(repeat.added, 0);
  assert.equal(repeat.restoredBins, 0);
  assert.equal(repeat.tokens[0].id, 'a');
  assert.equal(repeat.tokens[0].token, 'fresh');
});

test('damaged file, conflicting identity, failed authentication and concurrent account change do not write a batch', async () => {
  const a = { id: 'a', name: 'same', binBase64: encodeConfigBin(buffer()) };
  const b = { id: 'b', name: 'same', binBase64: 'Ag==' };
  const archive = files => ({ format: BIN_ARCHIVE, version: 1, files });
  const db = database();
  const noAuth = () => assert.fail('bad input must fail preflight');
  for (const [files, problem] of [[[a, { ...b, binBase64: 'bad' }], /编码/], [[a, { ...b, id: 'a' }], /不同 BIN/]]) {
    await assert.rejects(importBinArchive(archive(files), [], db.access, noAuth), problem);
    assert.equal(db.rows.size, 0);
  }
  let calls = 0;
  await assert.rejects(importBinArchive(archive([a,b]), [], db.access, async () => {
    if (++calls === 2) throw new Error('private details');
    return 'temporary';
  }), /认证失败/);
  assert.equal(db.rows.size, 0);
  await assert.rejects(importBinArchive(archive([a]), [], db.access, async () => 'new',
    () => { throw new Error('changed'); }), /changed/);
  assert.equal(db.rows.size, 0);
  db.rows.set('a', Uint8Array.of(4).buffer);
  await assert.rejects(importBinArchive(archive([a]), [token()], db.access, noAuth), /冲突/);
  assert.deepEqual(db.rows.get('a'), Uint8Array.of(4).buffer);
});

test('pure import can restore a missing BIN beside a valid URL without replacing the source', async () => {
  const current = { ...token('a', 'url'), sourceUrl: 'https://example.invalid/fixture' };
  const db = database();
  const result = await importBinArchive({ format: BIN_ARCHIVE, version: 1,
    files: [{ id: 'a', name: 'same', binBase64: encodeConfigBin(buffer()) }] }, [current], db.access,
    () => assert.fail('existing account must not authenticate'));
  assert.equal(result.tokens[0].sourceUrl, current.sourceUrl);
  assert.equal(result.tokens[0].importMethod, 'url');
  assert.deepEqual(db.rows.get('a'), buffer());
});

test('page handlers export only selected references, merge successive subsets and import raw BIN into an empty device', async () => {
  const vue = readFileSync(new URL('../src/views/BatchDailyTasks.vue', import.meta.url), 'utf8');
  const source = vue.slice(vue.indexOf('const showConfigExport ='), vue.indexOf('// Scheduled Tasks Countdown'));
  const db = database(), storage = new Map(), errors = [], globals = [];
  const accounts = { value: [token('a'), token('b'), token('c')] };
  const groups = { value: [{ id:'G', name:'G', tokenIds:['a','b','c'] }] };
  const tasks = { value: [{ id:'T', name:'T', selectedTokens:['a','b','c'], connectedTokens:['a','b','c'], selectedTasks:['startBatch'] }] };
  for (const [index, item] of accounts.value.entries()) {
    db.rows.set(item.id, Uint8Array.of(index,255).buffer);
    storage.set(`daily-settings:${item.id}`, '{"enabled":true}');
  }
  let blob, read, auth = 0;
  const deps = { ref:value=>({value}), tokens:accounts, gameTokens:accounts, tokenGroups:groups, scheduledTasks:tasks,
    createTokenBinAccess:()=>db.access, useIndexedDB:()=>({}), batchSettings:{dreamPurchaseList:[]},
    autoConfig:{value:{enabled:false}}, remapTokenIds, exportBinArchive, importBinArchive, exportTokenRecords, importTokenRecords,
    removeRetiredTasks, transformToken:async () => `fixture-login-${++auth}`,
    URL:{createObjectURL:b=>{blob=b;return 'blob:fixture'}, revokeObjectURL(){}}, Blob,
    document:{createElement:()=>({click(){}}),body:{appendChild(){},removeChild(){}}},
    localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)},
    FileReader:class{readAsText(value){read=this.onload({target:{result:value}})}},
    message:{error:value=>errors.push(value),success(){},warning(){}}, saveScheduledTasks(){},
    normalizeExtrasSettings(){}, saveAutoConfig(){globals.push('week')}, saveBatchSettings(){globals.push('batch')},
  };
  const api = new Function(...Object.keys(deps), source+';return {exportConfig, importConfig};')(...Object.values(deps));
  async function download(options) { await api.exportConfig(options); return JSON.parse(await blob.text()); }
  async function upload(value) { await api.importConfig({file:{file:JSON.stringify(value)}}); await read; }
  const x = await download({ids:['a'],format:'config'});
  const y = await download({ids:['b'],format:'config'});
  const pure = await download({ids:['c'],format:'bin'});
  assert.deepEqual(x.tokens.map(t=>t.id), ['a']);
  assert.deepEqual(x.tokenGroups[0].tokenIds, ['a']);
  assert.deepEqual(x.scheduledTasks[0].selectedTokens, ['a']);
  assert.equal(x.scheduledTasks[0].connectedTokens, undefined);
  assert.deepEqual(x.tokenSettings.map(i=>i.tokenId), ['a']);
  assert.equal(x.autoWeeklySchedule, undefined);
  assert.equal(x.batchSettings, undefined);
  accounts.value=[]; tasks.value=[]; groups.value=[]; db.rows.clear(); storage.clear();
  await upload(pure); await upload(pure);
  assert.deepEqual(errors, []);
  assert.equal(auth,1);
  assert.deepEqual(JSON.parse(storage.get('gameTokens')).map(t=>t.id), ['c']);
  assert.deepEqual([...storage.keys()], ['gameTokens']);
  assert.equal(tasks.value.length+groups.value.length,0);
  assert.deepEqual(db.rows.get('c'), Uint8Array.of(2,255).buffer);
  await upload(x); await upload(y); await upload(x);
  assert.deepEqual(errors, []);
  assert.deepEqual(accounts.value.map(t=>t.id), ['c','a','b']);
  assert.deepEqual(groups.value[0].tokenIds,['a','b']);
  assert.deepEqual(tasks.value[0].selectedTokens,['a','b']);
  assert.deepEqual(globals,[]);
});
