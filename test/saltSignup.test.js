import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { batchSaltSignup, runSaltSignup, saltSignupDay } from "../src/utils/batch/tasksSaltSignup.js";
import { createScheduledTaskAdapters } from "../src/utils/batch/scheduledTaskAdapters.js";
import { createConnectionSlots } from "../src/utils/batch/connectionSlots.js";
import { availableTasks } from "../src/utils/batch/constants.js";
import { matchesCronExpression, validateCronExpression } from "../src/utils/batch/cronUtils.js";

// 只有俱乐部成员结构来自既有脱敏样例。盐场状态、角色时间及所有回执均为人工构造。
const read = file => readFileSync(new URL(file, import.meta.url), "utf8");
const { legion } = JSON.parse(read("./fixtures/bonfire-live-redacted.json"));
const now = Date.parse("2026-12-26T10:00:00+08:00");
const write = "legion_signup";
const readRole = "role_getroleinfo";
const readClub = "legion_getinfo";
const ref = value => ({ value });
function memory() {
  const entries = new Map();
  return { getItem: k => entries.get(k) ?? null, setItem: (k,v) => entries.set(k,v), removeItem: k => entries.delete(k) };
}
function setup() {
  const h = { storage: memory(), sleep: async () => {}, calls: [], id: 100, club: 77, ms: now, before: 0, after: now/1000, sent: 0 };
  h.env = { navigator: { locks: { request: async (_name, _opts, action) => action() } } };
  h.role = () => ({ role: { roleId: h.id, legionId: h.club, statisticsTime: { "legion:signup": h.sent ? h.after : h.before } } });
  h.send = async (cmd, body, ready) => {
    assert.deepEqual(body, {});
    h.calls.push(cmd);
    if (cmd === readRole) return h.role();
    if (cmd === readClub) return h.legion || legion;
    assert.equal(cmd, write);
    assert.ok(ready());
    h.sent++;
    if (h.fail) throw h.fail;
    return {};
  };
  h.run = (overrides = {}) => runSaltSignup({ ...h, now: () => h.ms, ...overrides });
  return h;
}

test("北京时间周六两端、跨日和自建 Cron 的星期字段", async () => {
  const hour = 3600000;
  for (const ms of [now-2*hour-1, now+8*hour, now-24*hour, now+24*hour]) {
    const h = setup(); h.ms = ms;
    assert.equal((await h.run()).status, "skipped"); assert.deepEqual(h.calls, []);
  }
  assert.equal(saltSignupDay(now-2*hour), "261226");
  assert.equal(saltSignupDay(now+8*hour-1), "261226");
  assert.ok(validateCronExpression("0 10 * * 6").valid);
  assert.ok(matchesCronExpression("0 10 * * 6", new Date(2026,11,26,10,0)));
  assert.ok(!matchesCronExpression("0 10 * * 6", new Date(2026,11,25,10,0)));
});

test("仅已核实团长可发空参数报名，秒和毫秒标记均可回读", async () => {
  for (const after of [now/1000, now, String(now/1000)]) {
    const h = setup(); h.after = after; h.before = (now - 7*86400000)/1000;
    assert.equal((await h.run()).status,"completed");
    assert.deepEqual(h.calls,[readRole,readClub,write,readRole]);
    assert.equal((await h.run()).status,"skipped"); assert.equal(h.sent,1);
  }
  const h = setup(); h.before = now-1000;
  assert.equal((await h.run()).status, "skipped"); assert.equal(h.sent,0);
});

test("副团长、普通成员、无团和身份冲突不写，错误码仅限对应查询", async () => {
  for (const id of [101,102]) {
    const h = setup(); h.id=id;
    assert.equal((await h.run()).status,"skipped"); assert.equal(h.sent,0);
  }
  for (const change of [{club:-1}, {club:0}, {legion:{code:2300070}}]) {
    const h = Object.assign(setup(), change);
    assert.equal((await h.run()).status,"skipped"); assert.equal(h.sent,0);
  }
  for (const change of [{id:99}, {club:15}, {legion:{info:{...legion.info,leaderId:101}}}, {expectedRoleId:101}]) {
    const h = Object.assign(setup(), change);
    assert.equal((await h.run()).status,"failed"); assert.equal(h.sent,0);
  }
});

test("正常回执后统计延迟只补读角色，停止后不补读", async () => {
  for (const stop of [true,false]) {
    const h=setup(); h.after=0; let stopped=false;
    const row=await h.run({stopped:()=>stopped,sleep:async()=>{stopped=stop;h.after=now;}});
    assert.equal(row.status,stop?"warning":"completed");
    assert.equal(h.calls.filter(cmd=>cmd===readRole).length,stop?2:3);
    assert.equal(h.sent,1);
  }
});

test("同一俱乐部在两个调用中只写一次，下一周重新判断", async () => {
  const h = setup(); h.after = 0;
  const rows = await Promise.all([h.run(), h.run()]);
  assert.deepEqual(rows.map(r=>r.status),["warning","warning"]); assert.equal(h.sent,1);
  h.ms += 7*86400000; h.after = 0;
  assert.equal((await h.run()).status,"warning"); assert.equal(h.sent,2);
});

test("超时、空成功包、未确认错误码均待核验，重跑只回查", async () => {
  for (const fail of [undefined,new Error("timeout"),{code:2300280,requestCmd:write},{code:2300290,requestCmd:write}]) {
    const h = setup(); h.fail=fail; h.after=0;
    const r = await h.run();
    assert.equal(r.status,"warning"); if (fail?.code) assert.ok(r.text.includes(String(fail.code)));
    assert.equal((await h.run()).status,"warning"); assert.equal(h.sent,1);
    h.after = now; assert.equal((await h.run()).status,"skipped"); assert.equal(h.sent,1);
  }
  const h = setup(); h.fail=new Error("timeout");
  assert.equal((await h.run()).status,"completed"); assert.equal(h.sent,1);
});

test("服务端明确拒绝保留错误码，不把其他命令的错误或旧标记当成功", async () => {
  const h = setup(); h.fail={code:2300100,requestCmd:write}; h.after=0;
  assert.match((await h.run()).text,/2300100/);
  assert.equal((await h.run()).status,"failed"); assert.equal(h.sent,1);
  for (const change of [{after:now-3600000},{after:now+3600000},{after:0,fail:{requestCmd:readClub,code:2300100}}]) {
    const other=Object.assign(setup(),change);
    assert.equal((await other.run()).status,"warning");
  }
  for (const change of [{id:101},{club:78}]) {
    const h=setup();
    const r=await h.run({send:async (...args)=>{
      const data=await h.send(...args);
      if (args[0]===write) Object.assign(h,change);
      return data;
    }});
    assert.equal(r.status,"warning"); assert.equal(h.sent,1);
  }
});

test("跨过截止时间、停止、存储损坏及账号替换均阻止写入", async () => {
  for (const reason of ["late","stop","storage","lost","time","invalid","lock"]) {
    const h=setup();
    if(reason==="storage")h.storage.setItem=()=>{};
    if(reason==="invalid")h.storage.getItem=()=>"{";
    if(reason==="time")h.before=now+86400000;
    if(reason==="lock")h.env={};
    const row=await h.run({stopped:()=>reason==="stop" && h.calls.length===2,
      current:()=>reason!=="lost" || h.calls.length<2,
      now:()=>reason==="late" && h.calls.length===2 ? now+8*3600000 : now});
    assert.notEqual(row.status,"completed"); assert.equal(h.sent,0,reason);
  }
  const h=setup();
  const r=await h.run({send:(cmd,...args)=>cmd===write ? Promise.reject({saltNotSent:true}) : h.send(cmd,...args)});
  assert.equal(r.status,"failed"); assert.equal(h.sent,0);
  assert.equal((await h.run()).status,"completed");
});

function batch() {
  const h=setup(), opened=[], closed=[], results=[], logs=[], clients=new Map();
  const d={ tokens:ref(["A","B","C"].map(id=>({id,roleId:100,name:"name"+id,token:"hidden-"+id}))),
    selectedTokens:ref(["C"]),tokenStatus:{value:{},recordResult:(...args)=>results.push(args)},
    isRunning:ref(false),shouldStop:ref(false),currentRunningTokenId:ref(null),batchSettings:{maxActive:1},
    connectionQueue:createConnectionSlots(),env:h.env,storage:h.storage,now:()=>h.ms,sleep:h.sleep,addLog:l=>logs.push(l),
    acquireLease:async()=>1,releaseLease:async()=>{}, tokenStore:{
      getWebSocketStatus:id=>clients.has(id)?"connected":"disconnected",getWebSocketClient:id=>clients.get(id),
      createWebSocketConnection:async id=>{
        opened.push(id); const ws={socket:{},sendWithPromise:(cmd,b,_timeout,guard)=>h.send(cmd,b,guard)};
        clients.set(id,ws); return ws;
      },
      closeWebSocketConnectionAsync:async id=>{closed.push(id);clients.delete(id);},
      sendMessageWithPromise:(id,cmd,b)=>h.send(cmd,b)
    }};
  return {h,d,opened,closed,results,logs,clients};
}

test("计划只执行保存的账号，独立记录回查警告，释放临时连接并保留借用连接", async () => {
  const {d,h,opened,closed,results,logs}=batch();
  await d.tokenStore.createWebSocketConnection("A"); opened.length=0; h.after=0;
  d.acquireLease=()=>assert.fail("不能重复抢占");
  const adapters=createScheduledTaskAdapters({ deps:d,storage:d.storage,openReadOnly:()=>{},closeReadOnly:()=>{} });
  const rows=await adapters.batchSaltSignup(["A","A","B"]);
  assert.deepEqual(rows.map(r=>r.tokenId),["A","B"]);
  assert.deepEqual(rows.map(r=>r.status),["warning","skipped"]);
  assert.equal(rows[0].verificationRequired,true); assert.equal(results[0][4].verificationRequired,true);
  assert.deepEqual(opened,["B"]);assert.deepEqual(closed,["B"]);assert.equal(d.connectionQueue.active,0);
  assert.equal(h.sent,1); assert.equal(d.isRunning.value,false); assert.equal(d.currentRunningTokenId.value,null);
  assert.ok(!JSON.stringify(logs).includes("hidden-"));
});

test("一个账号连接失败后继续下一个，停止或非报名期不会建立新连接", async () => {
  const {d,h,opened}=batch();
  const create=d.tokenStore.createWebSocketConnection;
  d.tokenStore.createWebSocketConnection=id=>id==="A"?Promise.reject(new Error("hidden-A")):create(id);
  const rows=await batchSaltSignup(d,["A","B"]);
  assert.deepEqual(rows.map(r=>r.status),["failed","completed"]); assert.equal(d.connectionQueue.active,0);
  assert.ok(!JSON.stringify(rows).includes("hidden-A"));
  d.shouldStop.value=true; assert.equal((await batchSaltSignup(d,["C"]))[0].status,"stopped");
  d.shouldStop.value=false; h.ms+=86400000;
  assert.equal((await batchSaltSignup(d,["C"]))[0].status,"skipped"); assert.deepEqual(opened,["B"]);
});

test("日常按钮和定时任务同名，定时全选不代替显式报名", () => {
  assert.deepEqual(availableTasks.filter(t=>t.value==="batchSaltSignup"),[{label:"盐场报名",value:"batchSaltSignup"}]);
  const vue=read("../src/views/BatchDailyTasks.vue");
  assert.match(vue,/@click="handleSaltSignup"/);
  assert.match(vue,/taskName === "batchSaltSignup"[\s\S]{0,160}taskFunction\(\[\.\.\.availableTokens\]\)/);
  const select=new Function("taskForm","normalizeTowerTasks","availableTasks",
    vue.slice(vue.indexOf("const selectAllTasks ="),vue.indexOf("// Deselect all tasks"))+";selectAllTasks();");
  const t={selectedTasks:[]};select(t,v=>v,availableTasks); assert.ok(!t.selectedTasks.includes("batchSaltSignup"));
  t.selectedTasks=["batchSaltSignup"];select(t,v=>v,availableTasks); assert.ok(t.selectedTasks.includes("batchSaltSignup"));
});

async function transport() {
  const hook=registerHooks({resolve(s,c,next){
    if(s==="@/stores/cache")return {url:"data:text/javascript,"+encodeURIComponent("export const $CacheManager={getCache:()=>({}),delCache(){}}"),shortCircuit:true};
    if(s.endsWith("/logger.js"))return {url:"data:text/javascript,"+encodeURIComponent("const x=new Proxy({},{get:()=>()=>{}});export {x as wsLogger,x as gameLogger}"),shortCircuit:true};
    return next(s,c);
  }});
  try {
    const {XyzwWebSocketClient}=await import("../src/utils/xyzwWebSocket.js");
    const c=new XyzwWebSocketClient({url:"wss://offline.invalid"});
    c.connected=true;c.writes=0;c.socket={readyState:WebSocket.OPEN,send:()=>{c.writes++;}};
    c.registry.encodePacket=()=>new Uint8Array();
    return c;
  } finally { hook.deregister(); }
}

test("真实队列拒绝过期和已取消的报名，其他请求不受影响", async () => {
  const c=await transport();
  await assert.rejects(c.sendWithPromise(write,{},10),e=>e.saltNotSent && /超时/.test(e.message));assert.equal(c.sendQueue.length,0);
  c._processQueueLoop();
  try {
    await assert.rejects(c.sendWithPromise(write,{},600,()=>false),e=>e.saltNotSent===true);
    assert.equal(c.writes,0);
    const p=c.sendWithPromise("club_signup",{},600);
    const seq=c.seq;
    c._handlePromiseResponse({cmd:write+"resp",resp:seq,code:0}); assert.ok(c.promises[seq]);
    c._handlePromiseResponse({cmd:"club_signupresp",resp:seq,code:0,rawData:{ok:1}});
    assert.equal((await p).ok,1);
  } finally { clearInterval(c.sendQueueTimer); }
});

test("盐场写回执只认已发出的请求，拒绝错序、错命令和含糊的无序号包", async () => {
  for (const resp of ["number","legacy","error"]) {
    const c=await transport(); c._processQueueLoop();
    try {
      const p=c.sendWithPromise(write,{},1200,()=>true);
      const seq=c.seq, packet={cmd:write+"resp",resp:seq,code:0,rawData:{ok:1}};
      c._handlePromiseResponse(packet); assert.ok(c.promises[seq]);
      for(let i=0; i<100&&!c.writes; i++)await new Promise(r=>setTimeout(r,5));
      assert.equal(c.writes,1);
      c._handlePromiseResponse({...packet,resp:seq+1}); c._handlePromiseResponse({...packet,cmd:"syncresp"});
      c._handlePromiseResponse({...packet,cmd:"legion_getinforesp",code:2300070});
      assert.ok(c.promises[seq]);
      if(resp==="error"){
        c._handlePromiseResponse({...packet,code:2300280});
        await assert.rejects(p,e=>e.code===2300280 && e.requestCmd===write);
      } else {
        if(resp==="legacy"){
          c.saltSignupSent=2; c._handlePromiseResponse({...packet,resp:0}); assert.ok(c.promises[seq]);
          c.saltSignupSent=1;
        }
        c._handlePromiseResponse({...packet,resp:resp==="legacy"?0:seq});
        assert.equal((await p).ok,1);
      }
    } finally { clearInterval(c.sendQueueTimer); }
  }
});
