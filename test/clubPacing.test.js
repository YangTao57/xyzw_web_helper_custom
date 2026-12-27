import test from "node:test";
import assert from "node:assert/strict";
import { testClock } from "./helpers/clubTestClock.js";
import { warGuessChannel } from "../src/utils/batch/warGuessRewards.js";
import { createTasksStore } from "../src/utils/batch/tasksStore.js";
import { loadWarGuessDates } from "../src/utils/batch/warGuessSchedule.js";

test("多入口同时入队，正常回包计入起点间隔，失败后冷却且不重发", async () => {
  const samples = [0, 0.5, 0.999999, 0.22], calls = [];
  const c = testClock({random: () => samples.shift()});
  const results = await Promise.allSettled([0,1,2,3].map(i => c.pace(async () => {
    calls.push([i, c.now()]);
    await Promise.resolve();
    c.advance(150);
    if (i === 1) throw Object.assign(new Error("拒绝"), {code:400340});
  })));
  assert.deepEqual(calls, [[0,0],[1,430],[2,3080],[3,3610]]);
  assert.equal(results[1].reason.code, 400340);
  assert.equal(samples.length, 0);
  assert.equal(c.now(), 3760);
});

test("邮件的自然等待抵扣间隔，空闲后立即发送，不累计多笔额度", async () => {
  const c = testClock(), log = [];
  const send = () => c.pace(() => log.push(c.now()));
  await send();
  c.advance(1200);
  await send();
  c.advance(5000);
  await Promise.all([send(),send()]);
  assert.deepEqual(log,[0,1200,6200,6680]);
});

test("等待期间停止、撤销许可、更换账号或换连接，均能确认未发送并保留上次间隔", async () => {
  for (const why of ["stop","guard","account","socket","client"]) {
    const token = {id:"a",token:"ta"}, sent = [];
    let blocked = false, stop = false, valid = true;
    let client = {socket:{},sendWithPromise:async cmd => {sent.push(cmd);return {};}};
    const c = testClock({onSleep: () => {
      if (blocked) return;
      blocked = true;
      if (why==="stop") stop = true;
      if (why==="guard") valid = false;
      if (why==="account") token.token = "tb";
      if (why==="socket") client.socket = {};
      if (why==="client") client = {...client};
    }});
    const d = {tokens:{value:[token]},clubPace:c.pace,tokenStore:{getWebSocketClient:()=>client}};
    const channel = warGuessChannel(d,{...token},()=>stop);
    await channel.send("warguess_getrank",{});
    await assert.rejects(channel.send("warguess_startguess",{},5000,()=>valid),{warGuessNotSent:true});
    assert.deepEqual(sent,["warguess_getrank"]);
    assert.equal(c.now(),200);
    assert.equal(await c.pace(c.now),380);
  }
});

test("赛程请求在版本与配置之间被取消，不发第二个请求", async () => {
  const controller = new AbortController(), calls = [];
  const c = testClock({onSleep:()=>controller.abort()});
  const fetch = async path => { calls.push(path); return {ok:true,json:()=>({version:"paced_new"})}; };
  await assert.rejects(loadWarGuessDates(controller.signal,fetch,c.pace),{warGuessNotSent:true});
  assert.equal(calls.length,1);
});

test("两个原单买按钮共享计时，按账号顺序发原始参数，遇到 400340 保留警告且不补发",async()=>{
  const c=testClock(), records=[], sent=[];
  let rejectOnce = true;
  const d={selectedTokens:{value:["a","b"]},tokens:{value:[{id:"a"},{id:"b"}]},
    shouldStop:{value:false},isRunning:{value:false},currentRunningTokenId:{},
    tokenStatus:{value:{}},batchSettings:{maxActive:8},clubPace:c.pace,addLog:x=>records.push(x),
    tokenStore:{getWebSocketStatus:()=>"connected",sendMessageWithPromise:async(id,cmd,p,ms)=>{
      assert.equal(cmd,"legion_storebuygoods");assert.equal(ms,5000);
      sent.push([id,p,c.now()]);
      if (p.id===1 && rejectOnce) {rejectOnce=false;return {code:400340};}
      return {};
    }}};
  const old=createTasksStore(d);
  await old.legion_storebuygoods();
  await old.legionStoreBuySkinCoins();
  assert.deepEqual(sent.slice(0,3),[["a",{id:6},0],["b",{id:6},480],["a",{id:1},960]]);
  assert.deepEqual(sent.slice(3),Array.from({length:5},(_,i)=>["b",{id:1},3460+2300*i]));
  assert.equal(await c.pace(c.now),3460 + 4*2300 + 480);
  assert.deepEqual(d.tokenStatus.value,{a:"warning",b:"completed"});
  assert.ok(records.some(e=>e.type==="warning" && e.message.includes("400340")));
  assert.equal(d.isRunning.value,false);
});

test("商店、月赛、连续皮肤币和建连使用各自的间隔，慢响应后仍保留至少 100 ms", async () => {
  for (const [mode,lo,hi] of [
    ["shop",430,530], ["monthly",330,430], ["skin",2100,2500], ["open",350,450],
  ]) {
    for (const duration of [0,180,2800]) for (const sample of [0,0.999999]) {
      const c=testClock({random:()=>sample});
      await c.pace(()=>c.advance(duration),undefined,mode);
      const period=sample===0?lo:hi;
      const next=await c.pace(c.now);
      assert.equal(next,mode==="open" ? duration+period : Math.max(period,duration+100));
    }
  }
});

test("400340 无论通过异常还是回包返回，都从失败时刻再等 2–3 秒，不重复请求", async () => {
  for (const sample of [0,0.999999]) for (const reject of [false,true]) {
    const c=testClock({random:()=>sample});
    const attempts=[];
    const d={tokens:{value:[{id:"a"}]},clubPace:c.pace,tokenStore:{
      async sendMessageWithPromise(_,cmd) {
        attempts.push(cmd);c.advance(650);
        if (reject) throw Object.assign(new Error("refused"),{code:400340});
        return {code:400340};
      }
    }};
    const channel=warGuessChannel(d,{id:"a"},()=>false);
    await assert.rejects(channel.send("legion_storebuygoods",{id:7}),{code:400340});
    assert.deepEqual(attempts,["legion_storebuygoods"]);
    assert.equal(await c.pace(c.now),650+(sample===0?2000:3000));
  }
});
