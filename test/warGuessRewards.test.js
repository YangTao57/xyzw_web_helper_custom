import { openClubSession } from "../src/utils/batch/clubRequestPacer.js";
import { testClock } from "./helpers/clubTestClock.js";
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { runWarGuessRewards, warGuessChannel } from "../src/utils/batch/warGuessRewards.js";
import { canCheer } from "../src/utils/batch/warGuessSchedule.js";

const read = name => readFileSync(new URL(name, import.meta.url), "utf8");
const fixture = JSON.parse(read("./fixtures/war-guess-mail-20261227.json"));
const role = "role_getroleinfo", claim = fixture.claim.cmd, mail = fixture.mail.cmd;
const shop = fixture.shops[0].cmd, buy = fixture.buys[0].cmd;
const clock = Date.parse("2026-12-27T00:10:00+08:00");
function harness() {
  const values = new Map();
  const h = {
    values, calls: [], writes: [], hasMail: true, time: clock, stopped: false,
    coins: 0, amounts: { 3007: 5, 1022: 179193 }, counts: { 7: 0, 8: 0 },
    roleId: 100, clubId: 77,
    storage: { getItem: k => values.get(k) ?? null, setItem: (k,v) => values.set(k,v), removeItem: k => values.delete(k) },
    env: { navigator: { locks: { request: async (_,opts,action) => action() } } },
  };
  h.snapshot = () => ({ role: { roleId:h.roleId,legionId:h.clubId,items:{
    2101:{quantity:h.coins},3007:{quantity:h.amounts[3007]},1022:{quantity:h.amounts[1022]},
  }}});
  h.send = async (cmd, params) => {
    h.calls.push(cmd);
    if (cmd===role) return h.snapshot();
    if (cmd===mail) {
      assert.deepEqual(params,fixture.mail.req);
      const d=structuredClone(fixture.mail.data);
      if (!h.hasMail) d.list.shift();
      return d;
    }
    if (cmd===claim) {
      assert.deepEqual(params,fixture.claim.req); assert.equal(h.hasMail,true);
      h.writes.push("mail");h.hasMail=false;h.coins+=100;
      const d=structuredClone(fixture.claim.data); d.role.items[2101].quantity=h.coins;
      return d;
    }
    if (cmd===shop) { assert.deepEqual(params,{});return {buyGoods:{...h.counts}}; }
    if (cmd!==buy) throw Error("unexpected command");
    const original=fixture.buys.find(row=>row.req.id===params.id);
    assert.deepEqual(params,original.req);
    const d=structuredClone(original.data), r=d.reward[0];
    h.writes.push(params.id);
    h.coins-=20; h.counts[params.id]++; h.amounts[r.itemId]+=r.value;
    d.role.items[2101].quantity=h.coins;
    d.role.items[r.itemId].quantity=h.amounts[r.itemId];
    d.buyGoods={...h.counts};
    return d;
  };
  h.options = { send:h.send,now:()=>h.time,stopped:()=>h.stopped,storage:h.storage,env:h.env,
    expectedRole:100,sleep:async()=>{} };
  h.run = (extra={}) => runWarGuessRewards({...h.options,...extra});
  return h;
}

test("脱敏日志记录的 8、7 商品、邮件及余额与用户描述一致",()=>{
  assert.deepEqual(fixture.buys.map(r=>r.req),[{id:8,num:0},{id:7,num:0}]);
  assert.deepEqual(fixture.buys.map(r=>r.data.reward.map(x=>[x.itemId,x.value])),[[[1022,2000]],[[3007,100]]]);
  assert.deepEqual([fixture.claim,...fixture.buys].map(r=>r.data.role.items[2101].quantity),[100,80,60]);
  assert.deepEqual(fixture.shops.map(r=>[r.data.buyGoods[7],r.data.buyGoods[8]]),[[0,0],[0,0],[0,1],[1,1]]);
});

test("按用户列出的先后顺序，实际邮件回包和合成背包核对 100 → 80 → 60，重跑不重复领兑",async()=>{
  const h=harness();
  const first=await h.run();
  assert.equal(first.status,"completed",first.detail);
  assert.deepEqual(h.writes,["mail",7,8]);
  assert.match(first.detail,/邮件领取 100.*100红色随机碎片.*2000白玉.*剩余 60/);
  assert.equal(h.coins,60);
  assert.deepEqual(h.amounts,{3007:105,1022:181193});
  assert.equal((await h.run()).status,"skipped");
  assert.deepEqual(h.writes,["mail",7,8]);
});

test("原样回放白玉已购后的商品 7 回包，容许增量 roleId 和 itemId 为 0",async()=>{
  const h=harness(); h.hasMail=false; h.coins=80; h.counts[8]=1;
  const out=await h.run({send:async(c,p)=>{
    const d=await h.send(c,p);
    if(c===buy){assert.deepEqual(d,fixture.buys[1].data);return fixture.buys[1].data;}
    return d;
  }});
  assert.equal(out.status,"completed"); assert.deepEqual(h.writes,[7]); assert.equal(h.coins,60);
});

test("不足20跳过，20到39优先碎片，已购碎片时可以只换白玉，无助威币邮件不一键收其他邮件",async()=>{
  for (const [coins,owned,expected] of [[0,0,[]],[19,0,[]],[20,0,[7]],[39,0,[7]],[20,7,[8]],[40,8,[7]],[40,0,[7,8]]]) {
    const h=harness(); h.hasMail=false; h.coins=coins; if(owned)h.counts[owned]=1;
    const r=await h.run();assert.equal(r.status,expected.length?"completed":"skipped",r.detail);
    assert.deepEqual(h.writes,expected);assert.equal(h.coins,coins-20*expected.length);
    if(coins<20)assert.ok(!h.calls.includes(shop));
  }
});

test("邮件已领、晚到、未入团、奖励数量不同各按真实回读处理",async()=>{
  const h=harness();h.hasMail=false;
  const r=await h.run({afterCheer:true,sleep:async()=>{h.hasMail=true;}});
  assert.equal(r.status,"completed");assert.deepEqual(h.writes,["mail",7,8]);
  const x=harness(); x.clubId=-1;
  assert.equal((await x.run()).status,"completed");assert.deepEqual(x.writes,["mail"]);
  const y=harness();await y.run({send:async(c,p)=>{
    const d=await y.send(c,p);
    if(c===mail)d.list[0].state=3;
    return d;
  }});
  assert.deepEqual(y.writes,[]);
  const z=harness();await z.run({send:async(c,p)=>{
    const d=await z.send(c,p);
    if(c===claim){z.coins=35;d.role.items[2101].quantity=35;d.reward[0].value=35;}
    return d;
  }});
  assert.deepEqual(z.writes,["mail",7]);assert.equal(z.coins,15);
});

test("角色、商店或余额缺失不猜，缓存、并发与持久化异常均阻止重复提交",async()=>{
  for (const reason of ["role","shop","balance","storage","lock","mail"]) {
    const h=harness();h.hasMail=reason==="mail";h.coins=100;
    if(reason==="storage")h.storage.setItem=()=>{};
    const result=await h.run({env:reason==="lock"?{}:h.env,send:async(c,p)=>{
      const data=await h.send(c,p);
      if(reason==="role"&&c===role)data.role.roleId=999;
      if(reason==="balance"&&c===role)data.role.items[2101].quantity=null;
      if(reason==="shop"&&c===shop)delete data.buyGoods[7];
      if(reason==="mail"&&c===mail)data.list[0].roleId=101;
      return data;
    }});
    assert.equal(result.status,"warning",reason);assert.deepEqual(h.writes,[],reason);
  }
  const h=harness(); await Promise.all([h.run(),h.run()]);
  assert.deepEqual(h.writes,["mail",7,8]);
});

test("助威币扣错、奖励错、商店次数或角色异常都停在第一件",async()=>{
  for (const reason of ["coins","reward","counts","identity","inventory","shop","code"]) {
    const h=harness();
    const out=await h.run({send:async(c,p)=>{
      const d=await h.send(c,p);
      if(c===buy){
        if(reason==="coins")h.coins--;
        if(reason==="reward")d.reward[0].value=1;
        if(reason==="counts")d.buyGoods[7]=0;
        if(reason==="identity")h.roleId=101;
        if(reason==="inventory")h.amounts[3007]--;
        if(reason==="code")return {code:400000};
      }
      if(c===shop && reason==="shop" && h.writes.includes(7))d.buyGoods[7]=0;
      return d;
    }});
    assert.equal(out.status,"warning",reason); assert.deepEqual(h.writes,["mail",7],reason);
  }
});

test("超时后重入不会重发邮件或购买，游戏已购时只处理剩余商品，日志不含原始异常",async()=>{
  for(const blocked of [claim,buy]){
    const h=harness();let n=0;
    const run=()=>h.run({send:(c,p)=>{
      if(c===blocked){n++;throw Error("token=private-timeout");}
      return h.send(c,p);
    }});
    for(let i=0;i<2;i++){
      const out=await run();assert.equal(out.status,"warning"); assert.doesNotMatch(out.detail,/private/);
    }
    assert.equal(n,1);
    if(blocked===buy) {
      h.coins=80; h.counts[7]=1;
      assert.equal((await runWarGuessRewards(h.options)).status,"completed");assert.deepEqual(h.writes,["mail",8]);
    }
  }
});

test("停止、跨日和账号变更不继续发送，已知未发出允许稍后手动恢复",async()=>{
  for (const reason of ["stop","day","changed","cancel"]){
    const h=harness();h.hasMail=false;h.coins=100;
    await h.run({send:async(c,p)=>{
      if(c===buy&&reason==="cancel")throw {warGuessNotSent:true};
      const data=await h.send(c,p);
      if(c===shop){
        if(reason==="stop")h.stopped=true;
        if(reason==="day")h.time+=86400000;
        if(reason==="changed")h.roleId=101;
      }
      return data;
    }});
    assert.deepEqual(h.writes,[]);
    if(reason==="cancel"){await h.run();assert.deepEqual(h.writes,[7,8]);}
  }
});

const source = read("../src/utils/batch/tasksHangUp.js").replace(/^import\s[\s\S]*?from\s*["'][^"']+["'];\s*/gm,"")
  .replace("export function createTasksHangUp","function createTasksHangUp");
const create = new Function("openClubSession","canCheer","warGuessChannel","runWarGuessRewards",source+";return createTasksHangUp;")(openClubSession,
  end=>canCheer(end,clock),warGuessChannel,runWarGuessRewards);
test("真实执行器对正常助威、满次、异常和单独补领分别分流，仅处理选中账号",async()=>{
  for(const mode of ["normal","full","error","empty","only","deadline"]) {
    const h=harness(), calls=[], status={};let released=0;
    const d={clubPace:testClock().pace,tokens:{value:[{id:"a",roleId:100,name:"甲"},{id:"b",roleId:101,name:"乙"}]},
      selectedTokens:{value:["a","a"]},tokenStatus:{value:status},shouldStop:{value:false},isRunning:{value:false},
      currentRunningTokenId:{},addLog:()=>{},message:{warning(){},success(){}},
      warGuessRuntime:{storage:h.storage,env:h.env,now:h.options.now,sleep:h.options.sleep},
      openWarConnection:async id=>assert.equal(id,"a"),releaseConnectionSlot:()=>released++,
      tokenStore:{closeWebSocketConnection:()=>{},sendMessageWithPromise:async(id,c,p)=>{
        calls.push(c);assert.equal(id,"a");
        if(c==="warguess_getguesscoinreward")return {};
        if(c==="warguess_getrank")return {list:[{id:42,guessNum:mode==="full"?20:15}]};
        if(c==="warguess_startguess"){
          if(mode==="error")throw Error("timeout");
          if(mode==="empty")return {};
          assert.deepEqual(p,{guessCoin:5,legionId:42});return {guessLegion:{id:42,guessNum:20}};
        }
        return h.send(c,p);
      }}};
    const t=create(d);
    if(mode==="only")await t.batchWarGuessRewards();
    else await t.batchWarGuessCheer(42,20,mode==="deadline"?clock:Date.parse("2026-12-27T19:55:00+08:00"));
    if(["normal","full","only"].includes(mode)){
      assert.equal(status.a,"completed");assert.deepEqual(h.writes,["mail",7,8]);
    }else assert.deepEqual(h.writes,[]);
    assert.equal(calls.includes("warguess_startguess"),["normal","error","empty"].includes(mode));
    if(mode==="only")assert.ok(!calls.some(c=>c.startsWith("warguess")));
    assert.equal(released,mode==="deadline"?0:1); assert.equal(d.isRunning.value,false);
  }
});

async function transport(){
  const hook=registerHooks({resolve(s,c,next){
    if(s==="@/stores/cache")return {url:"data:text/javascript,"+encodeURIComponent("export const $CacheManager={getCache:()=>({}),delCache(){}}"),shortCircuit:true};
    if(s.endsWith("/logger.js"))return {url:"data:text/javascript,"+encodeURIComponent("const x=new Proxy({},{get:()=>()=>{}});export {x as wsLogger,x as gameLogger}"),shortCircuit:true};
    return next(s,c);
  }});
  try {
    const {XyzwWebSocketClient}=await import("../src/utils/xyzwWebSocket.js");
    const c=new XyzwWebSocketClient({url:"wss://offline.invalid"});
    c.connected=true;c.sent=[];c.socket={readyState:WebSocket.OPEN,send:()=>c.sent.push(1)};
    c.registry.encodePacket=()=>new Uint8Array();
    return c;
  }finally{hook.deregister();}
}

test("生产队列处理商店列表和购买，错序、串包、超时和停止保护不影响旧商店",async()=>{
  const c=await transport();
  assert.equal(c.registry.build(shop,0,1,{}).cmd,shop);
  const args={id:7,num:0},guard=()=>true;
  await assert.rejects(c.sendWithPromise(buy,args,15,guard),e=>e.warGuessNotSent);
  assert.equal(c.sendQueue.length,0); c._processQueueLoop();
  try {
    await assert.rejects(c.sendWithPromise(claim,{category:0},800,()=>false),e=>e.warGuessNotSent);
    assert.equal(c.sent.length,0);
    for (const cmd of [mail,shop,buy,claim]){
      const p=c.sendWithPromise(cmd,cmd===buy?args:{},1800,guard);
      const id=c.seq, packet={cmd:cmd+"resp",resp:id,code:0,rawData:{ok:true}};
      c._handlePromiseResponse(packet);assert.ok(c.promises[id]);
      for(let i=0;i<100 && !c.promises[id]?.warGuessSent;i++)await new Promise(r=>setTimeout(r,6));
      c._handlePromiseResponse({...packet,resp:id+9});c._handlePromiseResponse({...packet,cmd:"syncresp"});
      assert.ok(c.promises[id]);c._handlePromiseResponse({...packet,resp:cmd===shop?0:id});assert.ok((await p).ok);
    }
    const p=c.sendWithPromise(buy,{id:6},1000);
    c._handlePromiseResponse({cmd:buy+"resp",resp:c.seq,code:0,rawData:{ok:1}});
    assert.equal((await p).ok,1);
  }finally{clearInterval(c.sendQueueTimer);}
});
