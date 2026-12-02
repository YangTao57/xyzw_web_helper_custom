import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createStarIntentStore, createStarWriteQueue, runStarAccount } from "../src/utils/batch/starUpgrade.js";
import { batchStarUpgrade } from "../src/utils/batch/tasksStarUpgrade.js";
import { HERO_DICT } from "../src/utils/HeroList.js";

const records = JSON.parse(readFileSync(new URL("./fixtures/star-upgrade-20261202.json", import.meta.url))).records;
const HERO = "hero_heroupgradestar", BOOK = "book_upgrade", GROUP = "book_batchupgrade", READ = "role_getroleinfo";
const immediate = async () => {};
const role = () => ({ roleId: 765, heroes: {}, items: {} });
const base = () => ({ catalog: HERO_DICT, intents: createStarIntentStore(), pause: immediate,
  write: async (_, stop, fn) => { assert.equal(stop(), false); return fn(); } });
function hero(state, id, star, book, quantity) {
  state.heroes[id] = { star, bookStar: book };
  state.items[id] = { quantity };
}
function server(state, mutate) {
  const calls = [], reads = [];
  return { calls, reads, send: async (cmd, args) => {
    if (cmd === READ) { reads.push(cmd); return { role: structuredClone(state) }; }
    calls.push({ cmd, args }); return mutate(cmd, args);
  } };
}
function applyRecorded(state, row) {
  const { heroes, items } = row.reply.data.role;
  if (row.cmd === HERO) {
    const id = row.args.heroId;
    state.heroes[id].star = heroes[id].star;
    if (items[id]) state.items[id] = { ...items[id] }; else delete state.items[id];
  } else for (const [id, h] of Object.entries(heroes)) state.heroes[id].bookStar = h.bookStar;
  // Production resolves the inner body, whose top-level keys do not include code.
  return row.reply.data;
}
const setupFirst = () => {
  const state = role();
  for (const r of records.slice(0, 13)) {
    const id = r.args.heroId, patch = r.reply.data.role, star = patch.heroes[id].star;
    // Explicit synthetic pre-state; original recording contains write deltas only.
    const prior = star - 1;
    hero(state, id, prior, prior, (patch.items[id]?.quantity || 0) + (star <= 5 ? 8 : 40));
  }
  return state;
};

test("真实13次英雄升星及四个阵营回包，每一名的图鉴星级与前一阶段对应", async () => {
  const state = setupFirst(), env = base();
  const svc = server(state, (cmd, args) => {
    const r = records.find(r => r.cmd === cmd && (cmd === HERO ? r.args.heroId === args.heroId : r.args.club === args.club));
    assert.deepEqual(args, r.args); return applyRecorded(state, r);
  });
  const first = await runStarAccount({ ...env, ...svc, mode: "hero" });
  assert.equal(first.status, "completed"); assert.match(first.details[0], /已确认 13 名/);
  const second = await runStarAccount({ ...env, ...svc, mode: "book" });
  assert.equal(second.status, "completed"); assert.match(second.details[0], /已确认 13 名/);
  assert.deepEqual(svc.calls.slice(13).map(r => r.args.club), [1,2,3,4]);
  assert.deepEqual(records.filter(r => r.cmd === GROUP).map(r => Object.keys(r.reply.data.role.heroes).length), [2,2,7,2]);
  assert.ok(Object.values(state.heroes).every(h => h.bookStar === h.star));
  assert.equal((await runStarAccount({ ...env, ...svc, mode: "book" })).status, "skipped");
  assert.equal(svc.calls.length, 17);
});

test("开包以后3名英雄及3笔真实单点图鉴，无进展的阵营回包和完整回读使用人工样例", async () => {
  const state = role(), env = base(), pack = records.find(r => r.cmd === "item_openpack");
  assert.equal(pack.args.number, 150); assert.equal(pack.reply.data.role.items[122].quantity, 18);
  const later = records.slice(records.indexOf(pack) + 1);
  for (const r of later.filter(r => r.cmd === HERO)) {
    const id = r.args.heroId, prior = r.reply.data.role.heroes[id].star - 1;
    hero(state, id, prior, prior, pack.reply.data.role.items[id].quantity);
  }
  const svc = server(state, (cmd,args) => {
    if (cmd === GROUP) return { role: {} };
    const row = later.find(r => r.cmd === cmd && r.args.heroId === args.heroId);
    assert.ok(row); return applyRecorded(state,row);
  });
  for (const mode of ["hero","book"]) {
    const result = await runStarAccount({ ...env, ...svc, mode });
    assert.equal(result.status, "completed"); assert.match(result.details[0], /已确认 3 名/);
  }
  assert.deepEqual(svc.calls.filter(r => r.cmd === BOOK).map(r => r.args.heroId), [101,109,120]);
  assert.deepEqual(Object.values(state.heroes).map(r=>r.bookStar), [4,7,6]);
  assert.ok(!svc.calls.some(r=>r.cmd==="item_openpack"));
});

test("当前角色的122可以连续跨过10次；缺碎片和满星不发请求", async () => {
  const state = role();
  hero(state,122,0,0,320); hero(state,101,30,30,1000); hero(state,109,7,7,39);
  const svc = server(state, (cmd, {heroId}) => {
    assert.equal(cmd,HERO); assert.equal(heroId,122);
    const s=++state.heroes[122].star;
    state.items[122].quantity -= s<=5 ? 8 : s<=10 ? 40 : 80;
    return {role:{heroes:{122:{star:s}}}};
  });
  const r=await runStarAccount({...base(), ...svc, mode:"hero"});
  assert.equal(r.status,"completed"); assert.equal(svc.calls.length,11); assert.equal(state.items[122].quantity,0);
  assert.equal((await runStarAccount({...base(),...svc,mode:"hero"})).status,"skipped");
});

test("高星跨档按目标档扣费，未知星级可见", async () => {
  const state=role(); hero(state,101,15,15,200); hero(state,109,20,20,400);
  hero(state,122,29,29,400); hero(state,130,31,31,1);
  const svc=server(state,(_, {heroId}) => {
    state.heroes[heroId].star++; delete state.items[heroId]; return {};
  });
  const r=await runStarAccount({...base(),...svc, mode:"hero"});
  assert.equal(r.status,"partial"); assert.equal(svc.calls.length,3); assert.match(r.warnings[0],/130.*31/);
});

test("有回执但没升、返回其他英雄、明确错误或库存与预计不符，都不能显示完成",async()=>{
  for (const scenario of ["unchanged","different","rejected","cost"]) {
    const state=role(); hero(state,101,3,2,16);
    const svc=server(state,()=>{
      if (scenario==="rejected") throw Object.assign(new Error("200400 操作太快"),{code:200400});
      if (scenario==="cost") {state.heroes[101].star=4;state.items[101].quantity=5;}
      return scenario==="different" ? {role:{heroes:{109:{star:4}}}} : {code:0};
    });
    const r=await runStarAccount({...base(),...svc,mode:"hero"});
    assert.ok(["warning","partial"].includes(r.status)); assert.equal(r.verificationRequired,true);
    assert.equal(svc.calls.length,1); assert.match(r.warnings[0], /101/);
    if (scenario==="rejected") assert.match(r.warnings[0], /200400/);
  }
});

test("超时已生效用角色读回确认；不重复同一步",async()=>{
  const state=role(); hero(state,109,6,6,44);
  const svc=server(state,()=>{state.heroes[109].star=7;state.items[109].quantity=4;throw new Error("请求超时");});
  const r=await runStarAccount({...base(),...svc,mode:"hero"});
  assert.equal(r.status,"completed");assert.equal(svc.calls.length,1);
});

test("重载后遇到未决，只读核验；已生效和稳定未动分开处理",async()=>{
  for (const written of [false,true]) {
    const storage=new Map();
    const backing={getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)};
    const state=role();hero(state,101,3,2,8);
    let lost=false,n=0;
    const send=async(cmd)=>{if(cmd===READ) {if(lost)throw new Error("连接中断");return {role:state};}
      n++;lost=true;throw new Error("超时");};
    let r=await runStarAccount({...base(),intents:createStarIntentStore(backing),send,mode:"hero"});
    assert.equal(r.status,"warning");assert.equal(storage.size,1);
    if(written){state.heroes[101].star++;state.items[101].quantity=0;}
    lost=false;
    r=await runStarAccount({...base(),intents:createStarIntentStore(backing),send,mode:"hero"});
    assert.equal(n,1);assert.equal(storage.size,0);assert.equal(r.status,written?"skipped":"warning");
    if(!written)assert.match(r.warnings[0],/本次仅核验/);
  }
});

test("阵营只改一部分，单点仅补真实余差；缺失阵营的122也能完成",async()=>{
  const state=role();hero(state,101,5,4,0);hero(state,122,6,3,0);
  const svc=server(state,(cmd,args)=>{
    if(cmd===GROUP && args.club===1)state.heroes[101].bookStar=5;
    if(cmd===BOOK){assert.equal(args.heroId,122);state.heroes[122].bookStar++;}
    return {role:{heroes:{}}};
  });
  const r=await runStarAccount({...base(),...svc,mode:"book"});
  assert.equal(r.status,"completed");assert.equal(svc.calls.filter(c=>c.cmd===BOOK).length,3);
  assert.equal(state.heroes[122].bookStar,6);
});

test("只有未知阵营的英雄时准确单点，已知阵营批量也能一并确认未收录英雄",async()=>{
  const state=role();hero(state,122,5,4,0);
  const single=server(state,(cmd,args)=>{assert.equal(cmd,BOOK);state.heroes[args.heroId].bookStar=5;return {};});
  const r=await runStarAccount({...base(),...single,mode:"book"});
  assert.equal(r.status,"completed");assert.equal(single.calls.length,1);
  state.heroes[122].bookStar=4;hero(state,101,5,4,0);
  const faction=server(state,(cmd,args)=>{assert.equal(cmd,GROUP);assert.equal(args.club,1);
    for(const h of Object.values(state.heroes))h.bookStar=5;
    return {role:{heroes:{101:{bookStar:5},122:{bookStar:5}}}};
  });
  const f=await runStarAccount({...base(),...faction,mode:"book"});
  assert.equal(f.status,"completed");assert.match(f.details[0],/已确认 2 名/);assert.equal(faction.calls.length,1);
});

test("阵营超时未确认、角色错配和稀疏快照均不会触发下一笔写入",async()=>{
  const state=role();hero(state,101,5,4,8);
  let svc=server(state,()=>{throw Error("请求超时");});
  const pending=await runStarAccount({...base(),...svc,mode:"book"});
  assert.equal(pending.status,"warning");assert.equal(svc.calls.length,1);
  for(const invalid of [{...state,roleId:0},{...state,roleId:2}, {roleId:765,heroes:{}}, {...state,heroes:{101:{}}}, {...state,items:null}]) {
    svc=server(invalid,()=>assert.fail("unexpected write"));
    const r=await runStarAccount({...base(),...svc,mode:"hero",expectedRole:765});
    assert.equal(r.status,"warning");assert.equal(svc.calls.length,0);
  }
});

test("已发请求遇到用户停止，先核验在途星级，不发送下一笔",async()=>{
  const state=role();hero(state,101,3,2,16);let stopped=false;
  const svc=server(state,()=>{state.heroes[101].star++;state.items[101].quantity-=8;stopped=true;return {};});
  const r=await runStarAccount({...base(),...svc,mode:"hero",stopped:()=>stopped});
  assert.equal(r.status,"stopped");assert.equal(svc.calls.length,1);assert.match(r.details[0],/已确认 1 名/);
});

test("混合账号与两种按钮共享单写队列；报错后仍留够间隔，取消排队不写入",async()=>{
  let now=0,active=0,peak=0;
  const queue=createStarWriteQueue({now:()=>now,pause:async d=>{now+=d;}}),starts=[],ends=[];
  const jobs=[HERO,HERO,GROUP,BOOK,BOOK].map((cmd,i)=>queue(cmd,()=>false,async()=>{
    starts.push(now);peak=Math.max(peak,++active);await Promise.resolve();now+=100;
    active--;ends.push(now);if(i===1)throw Error("timeout");
  }));
  jobs.push(queue(HERO,()=>true,()=>assert.fail("cancelled write")));
  const results=await Promise.allSettled(jobs);
  assert.equal(peak,1);assert.equal(results[1].status,"rejected");assert.equal(results.at(-1).status,"rejected");
  assert.deepEqual(starts.slice(1).map((t,i)=>t-ends[i]),[4000,4000,3000,2000]);
});

test("15个账号通过实际批量适配器，最多同时2个连接，每号保留自己的终态",async()=>{
  const ids=Array.from({length:15},(_,i)=>String(i+1)),ref=value=>({value});
  let active=0,peak=0,closed=0;
  const deps={selectedTokens:ref(ids),tokens:ref(ids.map(id=>({id,name:"T"+id,roleId:Number(id)}))),
    isRunning:ref(false),shouldStop:ref(false),tokenStatus:ref({}),batchSettings:{maxActive:20},currentRunningTokenId:ref(null),
    openStarConnection:async id=>{if(id==="3")throw Error("连接失败");peak=Math.max(peak,++active);await Promise.resolve();},
    closeStarConnection:async()=>{active--;closed++;},addLog(){},message:{info(){},warning(){}},
    tokenStore:{sendMessageWithPromise:async(id,cmd)=>{assert.equal(cmd,READ);return {role:{roleId:Number(id),heroes:{101:{star:30}},items:{}}};}}};
  const results=await batchStarUpgrade(deps,"hero",HERO_DICT);
  assert.equal(results.length,15);assert.equal(results.filter(r=>r.status==="skipped").length,14);
  assert.equal(deps.tokenStatus.value["3"],"failed");assert.equal(peak,2);assert.equal(closed,14);
  assert.equal(deps.isRunning.value,false);
});

test("默认命令注册、带序号匹配及无序号的目标英雄核对",async()=>{
  const mock=id=>id==="@/stores/cache" ? "export const $CacheManager={}" :
    id.endsWith("/logger.js") ? "export const wsLogger={},gameLogger={}" :
    id.endsWith("/bonProtocol.js") ? "export const bonProtocol={},g_utils={}" : null;
  const hook=registerHooks({resolve(id,ctx,next){const code=mock(id);
    return code?{url:"data:text/javascript,"+encodeURIComponent(code),shortCircuit:true}:next(id,ctx);}});
  let ws;try{ws=await import("../src/utils/xyzwWebSocket.js");}finally{hook.deregister();}
  const registry=ws.registerDefaultCommands(new ws.CommandRegistry());
  const args={club:3,isArtifact:false,isSkin:false};
  assert.deepEqual(registry.build(GROUP,0,5,args).body,args);
  const run=(cmd,wire,others={})=>{
    let got=null;const c=Object.create(ws.XyzwWebSocketClient.prototype);
    c.promises={7:{originalCmd:cmd,starHeroId:101,resolve:v=>{got=v;},reject:e=>{throw e;}},...others};
    c._handlePromiseResponse(wire);return got;
  };
  const generic={cmd:"syncrewardresp",code:0,rawData:{role:{heroes:{101:{star:4}}}}};
  assert.ok(run(HERO,generic));assert.ok(run(HERO,{...generic,resp:7}));
  assert.equal(run(HERO,{...generic,resp:6}),null);
  assert.equal(run(HERO,{...generic,rawData:{role:{heroes:{109:{star:4}}}}}),null);
  assert.equal(run(HERO,generic,{8:{originalCmd:"role_getroleinfo"}}),null);
  assert.ok(run(BOOK,{cmd:"syncresp",code:0,rawData:{role:{heroes:{101:{bookStar:4}}}}}));
  assert.ok(run(GROUP,{cmd:"book_batchupgraderesp",code:0,rawData:{role:{}}}));
  assert.equal(run(GROUP,{cmd:"book_batchupgraderesp",resp:99,code:0,rawData:{}}),null);
  const idle=Object.create(ws.XyzwWebSocketClient.prototype);
  Object.assign(idle,{connected:true,socket:{readyState:1},seq:0,promises:{},sendQueue:[]});
  await assert.rejects(idle.sendWithPromise(HERO,{heroId:122},5),/超时/);
  assert.deepEqual(idle.sendQueue,[]);assert.equal(Object.keys(idle.promises).length,0);
});
