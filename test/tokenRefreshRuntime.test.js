import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { createTasksToken } from '../src/utils/batch/tasksToken.js';
import { generateDayPlan } from '../src/utils/autoSchedule/planGenerator.js';
import { resolvePlanTokens } from '../src/utils/autoSchedule/batchResolver.js';
import { getDueState, canRetry } from '../src/utils/autoSchedule/scheduleGuard.js';
import { gameTimestamp } from '../src/utils/autoSchedule/activityCycle.js';
import { createAutoScheduler } from '../src/utils/autoSchedule/scheduler.js';
import { createScheduleStorage } from '../src/utils/autoSchedule/scheduleStorage.js';
const source=readFileSync(new URL('../src/stores/tokenStore.ts',import.meta.url),'utf8');
const section=source.slice(source.indexOf('// Token刷新尝试记录'),source.indexOf('// 游戏消息处理'));
const code=ts.transpileModule(section,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
function refreshHarness(method='url',overrides={}) {
 const data={value:[{id:'a',name:'A',importMethod:method,sourceUrl:'https://fixture.invalid',token:'old'}]},logs=[],keys=[];let auth=0,reconnects=0,limited=0;
 const injected={ref:v=>({value:v}),gameTokens:data,wsLogger:Object.fromEntries(['info','warn','error'].map(k=>[k,(...v)=>logs.push(v)])),
  router:{currentRoute:{value:{path:'/tokens'}}},wsConnections:{value:{}},selectToken:()=>reconnects++,nextTick:async()=>{},localStorage:{getItem:()=>JSON.stringify(data.value)},
  updateToken:(id,patch)=>{const t=data.value.find(t=>t.id===id);if(!t)return false;Object.assign(t,patch);return true;},scheduleAuthUserRequest:async fn=>{limited++;return fn();},
  fetch:async()=>({ok:true,status:200,json:async()=>({token:'new'})}),getArrayBuffer:async key=>{keys.push(key);return new ArrayBuffer(2);},
  transformToken:async()=>{auth++;return 'new';},storeArrayBuffer:async()=>true,deleteArrayBuffer:async()=>{},AbortSignal,globalThis:{},navigator:{},...overrides};
 const methods=new Function(...Object.keys(injected),code+';return {attemptTokenRefresh,refreshTokenForSchedule};')(...Object.values(injected));
 return {...methods,data,logs,keys,injected,get auth(){return auth;},get reconnects(){return reconnects;},get limited(){return limited;}};
}
test('exactly one Monday Beijing 00:10 refresh plan and no other days',()=>{
 const plans=generateDayPlan('2026-10-19').filter(p=>p.scheduleId==='tokenRefresh');assert.equal(plans.length,1);const p=plans[0];assert.equal(p.batchId,'TOKENS');assert.equal(p.scheduledAt,gameTimestamp('2026-10-19',10));
 assert.equal(getDueState(p,null,gameTimestamp('2026-10-19',9)),null);assert.equal(getDueState(p,null,p.scheduledAt),'queued');assert.equal(getDueState(p,null,gameTimestamp('2026-10-19',16)),'missed');
 for(const date of ['2026-10-18','2026-10-20','2026-10-21','2026-10-22','2026-10-23','2026-10-24'])assert.equal(generateDayPlan(date).filter(p=>p.scheduleId==='tokenRefresh').length,0);
});
test('global refresh deduplicates all imported accounts independent of ABC groups',()=>{
 const cfg={batches:{A:{groupId:'g'},B:{groupId:'g'}}},groups=[{id:'g',tokenIds:['a']}],tokens=[{id:'a'},{id:'b'},{id:'a'}];
 assert.deepEqual(resolvePlanTokens({scheduleId:'tokenRefresh',batchId:'TOKENS'},cfg,groups,tokens).tokenIds,['a','b']);
 assert.equal(resolvePlanTokens({scheduleId:'daily',batchId:'A'},cfg,groups,tokens).status,'skipped');
});
for(const method of ['url','bin','wxQrcode'])test(method+' refresh persists credentials without reconnecting',async()=>{
 const h=refreshHarness(method);const result=await h.refreshTokenForSchedule('a');assert.equal(result.status,'completed');assert.equal(h.data.value[0].token,'new');assert.equal(h.reconnects,0);assert.equal(method==='url'?h.limited:h.auth,1);assert.doesNotMatch(JSON.stringify(h.logs),/https:\/\/fixture|old|new/);
});
test('legacy refresh retains boolean contract, reconnect option, and cooldown',async()=>{
 const h=refreshHarness();assert.equal(await h.attemptTokenRefresh('a',true),true);assert.equal(h.reconnects,1);assert.equal(await h.attemptTokenRefresh('a'),false);assert.equal(h.limited,1);
});
test('missing original credentials and unsupported methods skip with reasons',async()=>{
 for(const [method,overrides]of [['manual',{}],['bin',{getArrayBuffer:async()=>null}],['url',{}]]){
  const h=refreshHarness(method,overrides);if(method==='url')h.data.value[0].sourceUrl='';const r=await h.refreshTokenForSchedule('a');assert.equal(r.status,'skipped');assert.ok(r.reason);
 }
});
test('old BIN name fallback migrates successfully',async()=>{
 const keys=[],saved=[],deleted=[];const h=refreshHarness('bin',{getArrayBuffer:async k=>{keys.push(k);return k==='A'?new ArrayBuffer(2):null;},storeArrayBuffer:async k=>{saved.push(k);return true;},deleteArrayBuffer:async k=>deleted.push(k)});
 assert.equal((await h.refreshTokenForSchedule('a')).status,'completed');assert.deepEqual(keys,['a','A']);assert.deepEqual(saved,['a']);assert.deepEqual(deleted,['A']);
});
test('HTTP failures retain status and auth exceptions never log credentials',async()=>{
 const a=refreshHarness('url',{fetch:async()=>({ok:false,status:503})});assert.match((await a.refreshTokenForSchedule('a')).reason,/503/);
 const b=refreshHarness('bin',{transformToken:async()=>{throw {message:'BIN_SECRET',response:{status:401},config:{data:'BIN_SECRET'}};}});const r=await b.refreshTokenForSchedule('a');assert.equal(r.status,'failed');assert.match(r.reason,/401/);assert.doesNotMatch(JSON.stringify([r,b.logs]),/BIN_SECRET/);
});
test('concurrent same-account refresh authenticates only once',async()=>{
 let release;const gate=new Promise(r=>{release=r;});let count=0;
 const h=refreshHarness('bin',{transformToken:async()=>{count++;await gate;return 'new';}});const first=h.refreshTokenForSchedule('a');const second=await h.refreshTokenForSchedule('a');assert.equal(second.status,'warning');release();assert.equal((await first).status,'completed');assert.equal(count,1);
});
test('local persistence failure is warning rather than false success',async()=>{
 const h=refreshHarness('url',{localStorage:{getItem:()=> '[]'}});assert.equal((await h.refreshTokenForSchedule('a')).status,'warning');
});
test('task refresh is serial and deduplicated and continues after individual failure',async()=>{
 let active=0,peak=0;const called=[];const deps={selectedTokens:{value:['a','b','a','c']},tokenStatus:{value:{}},shouldStop:{value:false},isRunning:{value:false},addLog(){},tokenStore:{refreshTokenForSchedule:async id=>{active++;peak=Math.max(peak,active);called.push(id);await Promise.resolve();active--;if(id==='b')throw new Error('failure');return{status:'completed',reason:'done'};}}};
 const result=await createTasksToken(deps).batchRefreshTokens();assert.deepEqual(called,['a','b','c']);assert.equal(peak,1);assert.deepEqual(result.map(r=>r.status),['completed','failed','completed']);assert.equal(deps.isRunning.value,false);
});
function memory(){const m=new Map();return{getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,v),key:i=>[...m.keys()][i],get length(){return m.size;}};}
function locks(){const held=new Set();return{async request(name,opts,fn){if(held.has(name))return fn(null);held.add(name);try{return await fn({name});}finally{held.delete(name);}}};}
const flush=()=>new Promise(r=>setImmediate(r));
test('two tabs and reload execute Monday refresh once; manual retry cannot duplicate it',async()=>{
 const storage=createScheduleStorage(memory());storage.saveConfig({enabled:true});const lock=locks();let calls=0;const jobs=[];
 const make=()=>createAutoScheduler({storage,locks:lock,now:()=>gameTimestamp('2026-10-19',10),getGroups:()=>[],getTokens:()=>[{id:'a'}],enqueue:(p,k,run)=>{const job=run();jobs.push(job);return job;},execute:async()=>{calls++;return{status:'completed'};}});
 const a=make(),b=make();a.poll();b.poll();await Promise.all(jobs);assert.equal(calls,1);const r=storage.list()[0];assert.equal(canRetry({...r,status:'failed'},[]),false);a.dispose();b.dispose();await flush();const c=make();c.poll();await Promise.all(jobs);assert.equal(calls,1);c.dispose();
});
test('interrupted refresh record becomes unverified and is never replayed',async()=>{
 const storage=createScheduleStorage(memory());storage.saveConfig({enabled:true});const p=generateDayPlan('2026-10-19').find(p=>p.scheduleId==='tokenRefresh');storage.put(p.executionKey,{...p,status:'running'});let calls=0;
 const r=createAutoScheduler({storage,locks:locks(),now:()=>p.scheduledAt,getGroups:()=>[],getTokens:()=>[{id:'a'}],enqueue:(p,k,run)=>run(),execute:async()=>{calls++;return{status:'completed'};}});r.poll();await flush();assert.equal(calls,0);assert.equal(storage.get(p.executionKey).status,'warning');r.dispose();
});
