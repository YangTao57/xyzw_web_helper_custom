import { testClock } from "./helpers/clubTestClock.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hottestWarGuess } from "../src/utils/batch/tasksScheduledWarGuess.js";
import { createScheduledTaskAdapters } from "../src/utils/batch/scheduledTaskAdapters.js";
import { availableTasks } from "../src/utils/batch/constants.js";

// 赛程、榜单和背包均为人工样例。邮件与商店字段沿用已脱敏样本。
const read = name => readFileSync(new URL(name, import.meta.url), "utf8");
const fixture = JSON.parse(read("./fixtures/war-guess-mail-20261227.json"));
const vue = read("../src/views/BatchDailyTasks.vue");
const deadline = Date.parse("2026-12-27T19:55:00+08:00");
const vote = "warguess_startguess", rank = "warguess_getrank", role = "role_getroleinfo";
const ref = value => ({ value });
let version = 0;

function harness(clock = testClock()) {
  const memory = new Map(), clients = new Map(), seq=++version;
  const h={time:deadline-3600000, day:"2026/12/27", calls:[], closed:[], opened:[], logs:[], reports:[], writes:[],
    storage:{ getItem:k=>memory.get(k)??null,setItem:(k,v)=>memory.set(k,v),removeItem:k=>memory.delete(k) },
    queries:0, ranks:{
      a:[{id:12,rank:1,totalNum:20,guessNum:3},{id:13,rank:2,totalNum:301916,guessNum:2,name:"甲队"}],
      b:{x:{id:45,totalNum:321,guessNum:0,name:"乙队"},y:{id:55,totalNum:29}},
      c:[{id:98,totalNum:4,guessNum:20}],
    }};
  const tokens=["a","b","c"].map((id,i)=>({id,roleId:100+i,name:id,token:"private-"+id}));
  h.users=Object.fromEntries(tokens.map(t=>[t.id,{roleId:t.roleId,coins:0,mail:true,counts:{7:0,8:0}}]));
  const fakeSend=async (id,cmd,p)=>{
    h.calls.push([id,cmd]);
    if(h.before)await h.before(id,cmd,p);
    const u=h.users[id];
    if(cmd===role)return {role:{roleId:u.roleId,legionId:7,items:{2101:{quantity:u.coins},
      ...(u.extra ? {1038:{quantity:u.extra.balance},37011:{quantity:u.counts[205]},10003:{quantity:u.counts[202]}} : {}),
      3007:{quantity:u.counts[7]*100},1022:{quantity:u.counts[8]*2000}}}};
    if(cmd==="warguess_getguesscoinreward")return {};
    if(cmd===rank)return {list:h.ranks[id]};
    if(cmd===vote){
      h.writes.push([id,p.legionId,p.guessCoin]);
      if(h.lost)throw Error("private-secret");
      const entry=Object.values(h.ranks[id]).find(r=>r.id===p.legionId);
      entry.guessNum=(entry.guessNum||0)+p.guessCoin;
      return {guessLegion:{id:h.wrong?777:p.legionId,guessNum:entry.guessNum}};
    }
    if(cmd===fixture.mail.cmd){
      const m=structuredClone(fixture.mail.data.list[0]);m.roleId=u.roleId;
      return {list:u.mail?[m]:[],left:0};
    }
    if(cmd===fixture.claim.cmd){
      h.writes.push([id,"mail"]);u.mail=false;u.coins+=100;
      return structuredClone(fixture.claim.data);
    }
    if(cmd===fixture.shops[0].cmd)return {buyGoods:{...u.counts}};
    if(cmd===fixture.buys[0].cmd && u.extra && [205,202].includes(p.id)){
      const egg=p.id===205;
      u.counts[p.id]+=p.num;
      u.extra.balance-=p.num*(egg?1:10);
      h.writes.push([id,"buy",p.id,p.num]);
      return {buyGoods:{...u.counts},reward:[{type:3,itemId:egg?37011:10003,value:p.num}]};
    }
    if(cmd===fixture.buys[0].cmd){
      h.writes.push([id,"buy",p.id]);u.coins-=20;u.counts[p.id]++;
      const item=fixture.buys.find(r=>r.req.id===p.id);
      return {role:{roleId:0,items:{2101:{quantity:u.coins}}},buyGoods:{...u.counts},reward:item.data.reward};
    }
    throw Error("unexpected");
  };
  const d=h.deps={ clubPace:clock.pace,tokens:ref(tokens), selectedTokens:ref(["c"]), tokenStatus:{value:{},recordResult:(...a)=>h.reports.push(a)},
    now:()=>h.time, disposed:()=>!!h.disposed, sleep:async()=>{}, isRunning:ref(false), shouldStop:ref(false),
    env:{navigator:{locks:{request:async(_,opts,fn)=>fn()}}},batchSettings:{maxActive:2},
    addLog:event=>h.logs.push(event),releaseConnectionSlot:()=>{},
    warGuessFetch:async(url,{signal})=>{
      h.queries++; if (h.fail)throw Error("offline");
      if(signal.aborted)throw Error("aborted");
      return {ok:true,json:async()=>url.endsWith("version.json")?{version:"schedule_"+seq}:
        {LegionScheduleConf:{today:{legionWarType:2,serverDate:h.day}}}};
    },
    tokenStore:{getWebSocketStatus:id=>clients.has(id)?"connected":"disconnected",
      getWebSocketClient:id=>clients.get(id),sendMessageWithPromise:fakeSend}};
  h.open=async id=>{
    h.opened.push(id);clients.set(id,{socket:{},sendWithPromise:(cmd,p,ms,ready)=>{
      if(!ready())throw Error("cancelled");return fakeSend(id,cmd,p);
    }});
  };
  const adapters=createScheduledTaskAdapters({deps:d,storage:h.storage,openReadOnly:h.open,
    closeReadOnly:async id=>{clients.delete(id);h.closed.push(id);}});
  h.run=(ids=["a"])=>adapters.batchWarGuessAuto(ids);
  return h;
}

test("月度定时入口可显式保存且使用计划账号，全选不替用户选队",()=>{
  assert.deepEqual(availableTasks.filter(t=>t.value==="batchWarGuessAuto"),[{value:"batchWarGuessAuto",label:"月赛助威"}]);
  assert.match(vue,/label: "月度",[\s\S]{0,95}"batchWarGuessAuto"/);
  assert.match(vue,/taskName === "batchWarGuessAuto"\) \{[\s\S]{0,130}taskFunction\(\[\.\.\.availableTokens\]\)/);
  const all=new Function("taskForm","availableTasks","normalizeTowerTasks",
    vue.slice(vue.indexOf("const selectAllTasks ="),vue.indexOf("// Deselect all tasks"))+";selectAllTasks()");
  const t={selectedTasks:[]};all(t,availableTasks,v=>v);assert.ok(!t.selectedTasks.includes("batchWarGuessAuto"));
  t.selectedTasks=["batchWarGuessAuto"];all(t,availableTasks,v=>v);assert.ok(t.selectedTasks.includes("batchWarGuessAuto"));
});

test("按 totalNum 比较数值，热度并列按官方名次后按 ID，跳过坏榜",()=>{
  const pick=rows=>hottestWarGuess(rows)?.target?.id;
  assert.equal(pick([{id:1,totalNum:"99"},{id:"2",totalNum:"100"}]),2);
  assert.equal(pick([{id:1,totalNum:12,rank:2},{id:8,totalNum:12,rank:1}]),8);
  assert.equal(pick([{id:8,totalNum:0},{id:3,totalNum:0}]),3);
  for(const list of [null,[],[{id:1}], [{id:1,totalNum:-1}],[{id:0,totalNum:9}],
    [{id:2,totalNum:9},{id:2,totalNum:8}],[{id:1,guessNum:21,totalNum:6}],[{id:5,guessNum:-1,totalNum:9}]])
    assert.equal(hottestWarGuess(list),null);
});

test("一次读赛程，各账号分别选最高热度，合计已用5只发15，收信并完成两件兑换",async()=>{
  const h=harness();const rows=await h.run(["a","b","a"]);
  assert.equal(h.queries,2);
  assert.deepEqual(rows.map(r=>[r.tokenId,r.status]),[["a","completed"],["b","completed"]]);
  assert.deepEqual(h.writes.filter(w=>w[0]==="a"),[["a",13,15],["a","mail"],["a","buy",7],["a","buy",8]]);
  assert.deepEqual(h.writes.filter(w=>w[0]==="b"),[["b",45,20],["b","mail"],["b","buy",7],["b","buy",8]]);
  assert.equal(h.users.a.coins,60); assert.equal(h.users.b.coins,60);
  assert.match(rows[0].observations[0],/甲队.*301916.*15 次.*100红色随机碎片.*2000白玉/);
  assert.equal(h.reports.length,2); assert.ok(!h.calls.some(r=>r[0]==="c"));
  assert.deepEqual(h.closed.sort(),["a","b"]);assert.equal(h.deps.isRunning.value,false);
});

test("已满 20 只补邮件兑换，重跑不重复，借用连接保持打开",async()=>{
  const h=harness();await h.open("c");
  assert.equal((await h.run(["c"]))[0].status,"completed");
  assert.equal((await h.run(["c"]))[0].status,"skipped");
  assert.deepEqual(h.writes,[["c","mail"],["c","buy",7],["c","buy",8]]);
  assert.deepEqual(h.closed,[]);
});

test("非月赛、到期、赛程失败、排队前停止和页面卸载均不连接游戏",async()=>{
  for(const reason of ["future","expired","fail","stop","disposed"]){
    const h=harness();
    if(reason==="future")h.day="2027/01/24";
    if(reason==="expired")h.time=deadline;
    if(reason==="fail")h.fail=true;
    if(reason==="stop")h.deps.shouldStop.value=true;
    if(reason==="disposed")h.disposed=true;
    const [row]=await h.run();
    assert.equal(row.status,reason==="fail"?"warning":["stop","disposed"].includes(reason)?"stopped":"skipped");
    assert.deepEqual(h.opened,[]); assert.equal(h.writes.length,0);
  }
});

test("核对角色、读榜、跨越截止、停止及登记失败均不误提交",async()=>{
  for(const reason of ["changed","empty","stop","expired","storage"]){
    const h=harness();
    if(reason==="changed")h.users.a.roleId=555;
    if(reason==="empty")h.ranks.a=[];
    if(reason==="storage")h.storage.setItem=()=>{};
    h.before=async(_id,cmd)=>{
      if(cmd===rank&&reason==="stop")h.deps.shouldStop.value=true;
      if(cmd===rank&&reason==="expired")h.time=deadline;
    };
    const [r]=await h.run();assert.notEqual(r.status,"completed");assert.deepEqual(h.writes,[],reason);
    assert.deepEqual(h.closed,["a"]);
  }
});

test("助威超时不重发，确认满次后仍能补领；错队回执不兑换",async()=>{
  const h=harness(); h.lost=true;
  const [row]=await h.run();assert.equal(row.status,"warning");assert.ok(row.verificationRequired);
  assert.doesNotMatch(JSON.stringify([row,h.logs]),/private-secret/);
  h.lost=false;assert.equal((await h.run())[0].status,"warning");assert.deepEqual(h.writes,[["a",13,15]]);
  h.ranks.a[1].guessNum=17;await h.run();
  assert.deepEqual(h.writes,[["a",13,15],["a","mail"],["a","buy",7],["a","buy",8]]);
  const other=harness();other.wrong=true;assert.equal((await other.run())[0].status,"warning");
  assert.deepEqual(other.writes,[["a",13,15]]);
});

test("同角色多 Token 不重复提交，余额只有 20 时优先兑换碎片",async()=>{
  const h=harness();h.users.a.mail=false;h.users.a.coins=20;
  h.deps.tokens.value[1].roleId=h.users.b.roleId=100;h.deps.batchSettings.maxActive=1;
  const rows=await h.run(["a","b"]);
  assert.deepEqual(rows.map(r=>r.status),["completed","skipped"]);
  assert.deepEqual(h.writes,[["a",13,15],["a","buy",7]]);
});

test("一个账号读榜失败不影响其他账号，计划账号缺失不替换为界面勾选",async()=>{
  const h=harness();h.before=async(id,c)=>{if(id==="a"&&c===rank)throw Error("query failed");};
  const rows=await h.run(["gone","a","b"]);
  assert.deepEqual(rows.map(r=>r.status),["unavailable","failed","completed"]);
  assert.ok(h.writes.every(row=>row[0]==="b"));
});

test("定时助威的赛程、建连、榜单、助威、邮件和两次兑换跨账号连续间隔",async()=>{
  const time=testClock(), h=harness(time), stamps=[];
  h.before=(id,cmd)=>stamps.push([id,cmd,time.now()]);
  const results=await h.run(["a","b"]);
  assert.ok(results.every(row=>row.status==="completed"));
  assert.equal(h.queries,2);
  assert.equal(stamps[0][2],1360);
  assert.equal(stamps.length,34);
  for(let i=1;i<stamps.length;i++) {
    const [id,,at]=stamps[i], [previous,,before]=stamps[i-1];
    assert.equal(at-before,previous===id ? 380 : 780);
  }
  assert.deepEqual(stamps.filter(([,cmd])=>cmd===vote).map(([id])=>id),["a","b"]);
  assert.equal(h.writes.length,8);
});

test("助威登记后等待期间截止或手动停止，确认未提交才清理防重记录",async()=>{
  for(const why of ["stop","close"]){
    let h,ended=false;
    const key="xyzw_war_guess_auto_v1:"+deadline+":100";
    const time=testClock({onSleep:()=>{
      if(ended||h.storage.getItem(key)!=="pending")return;
      ended=true;
      if(why==="stop")h.deps.shouldStop.value=true;
      else h.time=deadline;
    }});
    h=harness(time);
    const [row]=await h.run();
    assert.equal(ended,true);
    assert.equal(row.status,why==="stop"?"stopped":"skipped");
    assert.equal(h.storage.getItem(key),null);
    assert.deepEqual(h.writes,[]);
    assert.deepEqual(h.closed,["a"]);
  }
});

test("拍手器返回 400340 中止本账号，下一账号仍然按间隔执行",async()=>{
  const time=testClock(),h=harness(time);
  let rejected, resumed;
  h.before=(id,cmd)=>{
    if(id==="a" && cmd==="warguess_getguesscoinreward"){
      rejected=time.now();throw Object.assign(new Error("refused"),{code:400340});
    }
    if(id==="b" && resumed===undefined) resumed=time.now();
  };
  const [a,b]=await h.run(["a","b"]);
  assert.equal(a.status,"warning");assert.match(a.details.join(),/400340/);
  assert.equal(b.status,"completed");assert.equal(resumed-rejected,2900);
  assert.ok(h.writes.every(([id])=>id==="b"));
});

test("定时完整助威、领信与四项兑换均复核，模拟一号约 10 秒，下一号不重置请求间隔",async()=>{
  const clock=testClock(), h=harness(clock), times=[];
  for(const u of Object.values(h.users)){
    u.extra={balance:165};
    Object.assign(u.counts,{205:0,202:0});
  }
  h.before=()=>{times.push(clock.now());clock.advance(120);};
  const results=await h.run(["a","b"]);
  assert.deepEqual(results.map(r=>r.status),["completed","completed"]);
  assert.equal(times.length,50);
  assert.equal(times[25]-times[0],9900);
  assert.equal(h.writes.length,12);
  for(const id of ["a","b"]){
    assert.equal(h.users[id].extra.balance,1);
    assert.deepEqual(h.writes.filter(([key])=>key===id).slice(-2),[[id,"buy",205,4],[id,"buy",202,16]]);
  }
});
