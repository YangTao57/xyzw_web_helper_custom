import { testClock } from "./helpers/clubTestClock.js";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { nextClubPurchase, runClubShop } from "../src/utils/batch/clubShop.js";
import { runWarGuessRewards } from "../src/utils/batch/warGuessRewards.js";
import { createScheduledTaskAdapters } from "../src/utils/batch/scheduledTaskAdapters.js";
import { availableTasks } from "../src/utils/batch/constants.js";
import { gameTimestamp, getGameWeekday } from "../src/utils/autoSchedule/activityCycle.js";
import { generateDayPlan, generateWeekPlan } from "../src/utils/autoSchedule/planGenerator.js";
import { createScheduleStorage, normalizeConfig } from "../src/utils/autoSchedule/scheduleStorage.js";
import { getDueState, summarizeEntries } from "../src/utils/autoSchedule/scheduleGuard.js";
import { createAutoScheduler } from "../src/utils/autoSchedule/scheduler.js";

const read = name => readFileSync(new URL(name, import.meta.url), "utf8");
const fixture = JSON.parse(read("./fixtures/club-shop-20261227.json"));
const vue = read("../src/views/BatchDailyTasks.vue");
const role = "role_getroleinfo", shop = "legion_storegoodslist", buy = "legion_storebuygoods";
const clock = gameTimestamp("2026-12-27", 600);
const catalog = {
  6:[1019,40,10101,1], 1:[1019,2,1020,1], 205:[1038,1,37011,1], 202:[1038,10,10003,1],
  7:[2101,20,3007,100], 8:[2101,20,1022,2000],
};
function memory() {
  const data = new Map();
  return { getItem:k=>data.get(k)??null, setItem:(k,v)=>data.set(k,v), removeItem:k=>data.delete(k),
    get length(){return data.size;}, key:i=>[...data.keys()][i] };
}

// 仅 fixture 内的商店字段来自脱敏操作记录。其余角色、完整背包、赛程和边界回包均是模拟数据。
function setup(salt=0, currency=0, counts={}) {
  const h = {roleId:100,club:9,storage:memory(),time:clock,stopped:false,env:{navigator:{locks:{request:async(k,o,f)=>f()}}},
    items:{1019:salt,1038:currency,2101:0,37011:2}, counts:{1:0,6:0,7:0,8:0,202:0,205:0,...counts}, calls:[], writes:[]};
  h.bag = () => Object.fromEntries(Object.entries(h.items).map(([id,quantity])=>[id,{itemId:Number(id),quantity}]));
  h.send = async (cmd, p) => {
    h.calls.push(cmd);
    if (cmd===role) return {role:{roleId:h.roleId,legionId:h.club,items:h.bag()}};
    if (cmd==="mail_getlist") return {list:[],left:0};
    if (cmd===shop) return {buyGoods:{...h.counts}};
    assert.equal(cmd,buy);
    const [item,price,award,multiplier]=catalog[p.id], n=p.num||1;
    h.writes.push([p.id,p.num]);
    assert.ok(h.items[item]>=price*n);
    h.items[item]-=price*n;
    h.items[award]=(h.items[award]||0)+multiplier*n;
    h.counts[p.id]+=n;
    return {buyGoods:{...h.counts},role:{roleId:0,items:{[item]:{itemId:0,quantity:h.items[item]},
      [award]:{itemId:0,quantity:h.items[award]}}},
      reward:Array.from({length:n},()=>({type:3,itemId:award,value:multiplier}))};
  };
  h.options={send:h.send,now:()=>h.time,stopped:()=>h.stopped,expectedRole:h.roleId,storage:h.storage,env:h.env,sleep:async()=>{}};
  h.run=(mode="weekly",send=h.send)=>runClubShop({...h.options,send},mode);
  return h;
}

test("按顺序回放 10 次列表和 8 笔购买，核对奖励明细、已购数及两种最终余额",async()=>{
  const h=setup(267,165);
  let index=0;
  const replay=async(cmd,p)=>{
    if(cmd===role)return h.send(cmd,p);
    const row=fixture[index++];
    assert.equal(row.cmd,cmd); assert.deepEqual(row.req,p);
    if(cmd===buy){
      for(const [id,v] of Object.entries(row.data.role.items))h.items[id]=v.quantity;
    }
    return structuredClone(row.data);
  };
  const weekly=await h.run("weekly",replay);
  assert.equal(weekly.status,"completed",weekly.detail);
  assert.match(weekly.detail,/四圣碎片×1.*皮肤币×5.*267→217/);
  const rewards=await h.run("monthly",replay);
  assert.equal(rewards.status,"completed",rewards.detail);
  assert.match(rewards.detail,/宠物蛋×4.*红玉×16.*道具 1038 165→1/);
  assert.equal(index,18);
  assert.deepEqual([h.items[1019],h.items[1038],h.items[37011],h.items[10003]],[217,1,6,16]);
});

test("初始 0–39 尽买，40–49 仅买碎片，50 及以上补齐，单买参数固定为 0",async()=>{
  for(let amount=0;amount<=55;amount++){
    const h=setup(amount), out=await h.run();
    const fragment=amount>=40?1:0;
    const skins=amount<40?Math.min(5,Math.floor(amount/2)):amount>=50?5:0;
    assert.equal(out.status,amount<2?"skipped":"completed",amount+" "+out.detail);
    assert.deepEqual(h.writes,[...(fragment?[[6,0]]:[]),...Array(skins).fill([1,0])]);
    assert.equal(h.items[1019],amount-40*fragment-2*skins);
    assert.ok(!h.calls.includes("mail_getlist"));
  }
});

test("皮肤币已买 2 次时补差，允许本周后续获得盐锭后再买碎片",async()=>{
  const h=setup(5,0,{1:2});
  assert.equal((await h.run()).status,"completed");
  assert.deepEqual(h.writes,[[1,0],[1,0]]);
  h.items[1019]=42;
  assert.equal((await h.run()).status,"completed");
  assert.deepEqual(h.writes,[[1,0],[1,0],[6,0],[1,0]]);
  h.items[1019]=100;
  h.time+=6*86400000;
  assert.equal((await h.run()).status,"skipped");
  assert.equal(h.writes.length,4);
  const x=setup(8,0,{6:1,1:4});
  assert.equal((await x.run()).status,"completed");
  assert.deepEqual(x.writes,[[1,0]]);
});

test("未增加周日跨零点中止条件，已启动的周购继续按最新角色与商店处理",async()=>{
  const h=setup(50);h.time=gameTimestamp("2026-12-27",1439);
  const out=await h.run("weekly",async(c,p)=>{
    const v=await h.send(c,p); if(c===buy&&p.id===6)h.time+=60000; return v;
  });
  assert.equal(out.status,"completed",out.detail);
  assert.equal(h.writes.length,6);
});

test("宠物蛋按余额补齐，红玉按 10 个道具一份且累计上限 60，重复运行无额外扣款",async()=>{
  for(const [n,e,j] of [[0,0,0],[1,1,0],[2,2,0],[3,3,0],[4,4,0],[13,4,0],[14,4,1],[165,4,16],[603,4,59],[604,4,60],[999,4,60]]){
    const h=setup(100,n);
    const out=await h.run("monthly");
    assert.equal(out.status,n?"completed":"skipped",out.detail);
    assert.deepEqual(h.writes,[...(e?[[205,e]]:[]),...(j?[[202,j]]:[])]);
    assert.equal(h.items[1038],n-e-10*j);assert.equal(h.items[1019],100);
    assert.equal((await h.run("monthly")).status,"skipped");
    assert.equal(h.writes.length,Number(!!e)+Number(!!j));
  }
  const partial=setup(0,900,{205:2,202:16});
  await partial.run("monthly");
  assert.deepEqual(partial.writes,[[205,2],[202,44]]);
});

test("全余额与已购数量组合的下一笔不得超支、超购或越过宠物蛋",()=>{
  for(let e=0;e<=4;e++)for(let j=0;j<=60;j++)for(let n=0;n<750;n++){
    const next=nextClubPurchase("monthly",n,n,{205:e,202:j});
    if(e<4&&n)assert.ok(next?.id===205 && next.num===Math.min(4-e,n));
    else if(n>=10&&j<60)assert.ok(next?.id===202 && next.num===Math.min(60-j,Math.floor(n/10)));
    else assert.equal(next,null);
  }
});

test("两个单品入口仅买所选商品，红玉预留宠物蛋用量，同日可补购",async()=>{
  const h=setup(0,22);
  assert.equal((await h.run("jade")).status,"completed");assert.deepEqual(h.writes,[[202,1]]);
  assert.equal((await h.run("eggs")).status,"completed");
  assert.deepEqual(h.writes,[[202,1],[205,4]]);
  assert.ok(!h.calls.includes("mail_getlist"));
  const r=setup(0,2);
  await r.run("eggs");r.items[1038]=12;await r.run("monthly");
  assert.deepEqual(r.writes,[[205,2],[205,2],[202,1]]);
});

test("助威币不足、邮件未到及已购 7/8 均独立处理道具 1038，正常情况先 7/8 再 205/202",async()=>{
  for (const [coins,counts,first] of [[0,{},[]],[19,{},[]],[20,{},[[7,0]]],[100,{7:1,8:1},[]],[100,{},[[7,0],[8,0]]]]){
    const h=setup(150,165,counts);h.items[2101]=coins;
    const out=await runWarGuessRewards(h.options);
    assert.equal(out.status,"completed",out.detail);
    assert.deepEqual(h.writes,[...first,[205,4],[202,16]]);
    assert.equal(h.items[1019],150);
    assert.equal((await runWarGuessRewards(h.options)).status,"skipped");
  }
  const bad=setup(55,165);bad.club=-1;
  assert.equal((await runWarGuessRewards(bad.options)).status,"skipped");
  assert.deepEqual(bad.writes,[]);
});

test("请求超时不重发，已确认没进网络的请求可以再次执行，进度回读可恢复",async()=>{
  const h=setup(50);let attempts=0;
  const noReply=(cmd,p)=>{if(cmd===buy){attempts++;throw Error("secret");}return h.send(cmd,p);};
  for (let i=0;i<2;i++) {
    const out=await h.run("weekly",noReply);
    assert.equal(out.status,"warning");assert.doesNotMatch(out.detail,/secret/);
  }
  assert.equal(attempts,1);
  h.counts[6]=1;h.items[1019]=10;
  assert.equal((await h.run()).status,"completed");
  assert.deepEqual(h.writes,Array(5).fill([1,0]));
  const x=setup(0,165);
  await x.run("monthly",(cmd,p)=>{if(cmd===buy)throw {warGuessNotSent:true};return x.send(cmd,p);});
  assert.equal((await x.run("monthly")).status,"completed");
  assert.deepEqual(x.writes,[[205,4],[202,16]]);
});

test("停止、账号和俱乐部变化、库存异常或商店次数不一致均不会继续买下一件",async()=>{
  for (const kind of ["stop","role","club","counts","coins","item","delta","reward","code","fresh","other"]) {
    const h=setup(0,165);
    const out=await h.run("monthly",async(c,p)=>{
      const reply=await h.send(c,p);
      if(c===buy){
        if(kind==="stop")h.stopped=true;
        if(kind==="role")h.roleId++;
        if(kind==="club")h.club++;
        if(kind==="counts")reply.buyGoods[205]=1;
        if(kind==="coins")h.items[1038]++;
        if(kind==="item")h.items[37011]--;
        if(kind==="delta")reply.role.items[1038].quantity++;
        if(kind==="reward")reply.reward.pop();
        if(kind==="code")return {code:400000};
        if(kind==="fresh")h.counts[205]=0;
        if(kind==="other")h.counts[202]=1;
      }
      return reply;
    });
    assert.equal(out.status,"warning",kind);assert.deepEqual(h.writes,[[205,4]],kind);
  }
});

test("无有效余额、商品次数、存储或身份时不扣款，已购与余额不足仅为正常跳过",async()=>{
  for(const kind of ["role","currency","missing","storage","stop","club","bought","empty"]) {
    const h=setup(50);
    if(kind==="role")h.roleId++;
    if(kind==="currency")h.items[1019]="bad";
    if(kind==="missing")delete h.counts[1];
    if(kind==="storage")h.storage.setItem=()=>{};
    if(kind==="stop")h.stopped=true;
    if(kind==="club")h.club=-1;
    if(kind==="bought")h.counts={6:1,1:5};
    if(kind==="empty")h.items[1019]=1;
    const out=await h.run();
    assert.equal(out.status,kind==="stop"?"stopped":["club","bought","empty"].includes(kind)?"skipped":"warning",kind);
    assert.deepEqual(h.writes,[]);
  }
});

test("同时点击同一角色不能按旧进度扣第二次，同批相同角色去重",async()=>{
  const h=setup(0,165);
  await Promise.all([h.run("monthly"),h.run("monthly")]);
  assert.deepEqual(h.writes,[[205,4],[202,16]]);
  const x=setup(2);
  const opts={...x.options,claimedRoles:new Set()};
  assert.equal((await runClubShop(opts,"weekly")).status,"completed");
  x.items[1019]=9;
  assert.equal((await runClubShop(opts,"weekly")).status,"skipped");
  assert.deepEqual(x.writes,[[1,0]]);
});

test("三种活动周均只有周一和周日排周购，按批次开关释放空档，未安排月度或盐场",()=>{
  for(const manualCycleOverride of ["box","blackMarket","recruit"]){
    const days=generateWeekPlan(clock,{manualCycleOverride});
    for(const {dateKey,items} of days){
      const base=gameTimestamp(dateKey), on=[0,1].includes(getGameWeekday(base));
      const weekly=items.filter(p=>p.scheduleId==="clubWeeklyShop");
      assert.deepEqual(weekly.map(p=>[p.batchId,(p.scheduledAt-base)/60000,p.reservedMinutes]),
        on?[["A",1350,30],["B",1380,30],["C",1410,30]]:[]);
      for(const p of weekly){
        assert.deepEqual(p.taskChain,["batchClubWeeklyShop"]);
        assert.equal(getDueState(p,null,p.scheduledAt),"queued");
        assert.equal(items.some(q=>q!==p&&q.scheduledAt<p.scheduledAt+1800000&&q.scheduledAt+q.reservedMinutes*60000>p.scheduledAt),false);
      }
      assert.equal(items.find(p=>p.scheduleId==="nightReserve").reservedMinutes,on?90:180);
      assert.ok(!items.some(p=>p.taskChain.some(id=>/WarGuess|ClubPet|ClubRed|Salt/.test(id))));
    }
  }
  for(let mask=0;mask<8;mask++){
    const cfg=normalizeConfig({batches:Object.fromEntries(["A","B","C"].map((key,i)=>[key,{taskEnabled:{clubWeeklyShop:!!(mask&(1<<i))}}]))});
    const base=gameTimestamp("2026-12-27");
    const items=generateDayPlan("2026-12-27",cfg).filter(x=>x.scheduledAt>=base+1260*60000&&(x.type==="reserved"||x.enabled));
    let cursor=base+1260*60000;
    for(const p of items){assert.equal(p.scheduledAt,cursor);cursor+=p.reservedMinutes*60000;}
    assert.equal(cursor,base+86400000);
  }
});

test("生产定时适配器使用计划账号，正常跳过不报警，临时连接关闭，已连接账号保留",async()=>{
  const a=setup(0,14), b=setup(8,165), sessions=new Map();
  b.roleId=101;
  const byId={a,b}, logs=[], closed=[];
  const send=(id,...args)=>byId[id].send(...args);
  const open=async id=>sessions.set(id,{socket:{},sendWithPromise:(c,p,t,ready)=>{assert.ok(ready());return send(id,c,p);}});
  await open("a");
  const deps={clubPace:testClock().pace,selectedTokens:{value:["other"]},tokens:{value:[{id:"a",token:"ta",roleId:100},{id:"b",token:"tb",roleId:101}]},
    tokenStatus:{value:{}},isRunning:{value:false},shouldStop:{value:false},env:a.env,batchSettings:{maxActive:2},addLog:r=>logs.push(r),
    tokenStore:{getWebSocketStatus:id=>sessions.has(id)?"connected":"disconnected",getWebSocketClient:id=>sessions.get(id),sendMessageWithPromise:send}};
  const adapter=createScheduledTaskAdapters({deps,storage:a.storage,openReadOnly:open,closeReadOnly:async id=>{closed.push(id);sessions.delete(id);}});
  const rows=await adapter.batchClubWeeklyShop(["a","b","a"]);
  assert.deepEqual(rows.map(x=>x.status),["skipped","completed"]);
  assert.equal(summarizeEntries(rows).status,"completed");
  assert.equal(summarizeEntries([rows[0]]).status,"skipped");
  assert.ok(rows.every(x=>!x.verificationRequired && !x.warnings.length && x.observations.length===1));
  assert.ok(logs.every(x=>x.type==="info"));
  assert.deepEqual(a.writes,[]);assert.deepEqual(b.writes,Array(4).fill([1,0]));
  assert.deepEqual(closed,["b"]);assert.equal(deps.isRunning.value,false);
  await adapter.batchClubPetEggs(["a"]);await adapter.batchClubRedJade(["a"]);
  assert.deepEqual(a.writes,[[205,4],[202,1]]);
  assert.ok(!a.calls.includes("mail_getlist"));
});

test("真实周调度按 A/B/C 保存的分组依次入队，同一日期的同一批次只触发一次",async()=>{
  const storage=createScheduleStorage(memory());
  storage.saveConfig({enabled:true,batches:{A:{groupId:"one"},B:{groupId:"two"},C:{groupId:"three"}}});
  const groups=["one","two","three"].map((id,i)=>({id,tokenIds:["token"+i]}));
  const tasks=[];let time=0, chain=Promise.resolve();
  const runtime=createAutoScheduler({storage,now:()=>time,locks:{request:(name,opt,cb)=>cb({name})},getGroups:()=>groups,
    getTokens:()=>groups.map(g=>({id:g.tokenIds[0]})),enqueue:(p,k,fn)=>chain=chain.then(fn),
    execute:async t=>{tasks.push(t);return {status:"skipped"};}});
  for (const date of ["2026-12-27","2026-12-28"])for(const min of [1350,1380,1410]){
    time=gameTimestamp(date,min);runtime.poll();runtime.tick();await chain;
  }
  runtime.dispose();
  assert.equal(tasks.length,6);
  assert.deepEqual(tasks.map(t=>t.selectedTokens[0]),[0,1,2,0,1,2].map(i=>"token"+i));
  assert.ok(tasks.every(t=>t.selectedTasks.join()==="batchClubWeeklyShop"));
});

test("原手动单品继续保留，新增三个按钮及任务均需显式选择，保留已勾选项",()=>{
  for(const name of ["一键购买四圣碎片","一键购买俱乐部5皮肤币","一键购买俱乐部周商品","一键购买4宠物蛋","一键购买红玉"])
    assert.ok(vue.includes(name));
  const select=new Function("taskForm","normalizeTowerTasks","availableTasks",
    vue.slice(vue.indexOf("const selectAllTasks ="),vue.indexOf("// Deselect all tasks"))+";selectAllTasks();");
  for(const name of ["batchClubWeeklyShop","batchClubPetEggs","batchClubRedJade"]) {
    assert.ok(availableTasks.some(item=>item.value===name));
    const form={selectedTasks:[]};select(form,v=>v,availableTasks);
    assert.ok(!form.selectedTasks.includes(name));
    form.selectedTasks=[name];select(form,v=>v,availableTasks);assert.ok(form.selectedTasks.includes(name));
  }
});

async function timedWeekly(accounts, latency = 0) {
  const time=testClock(), calls=[], sessions=new Map();
  const tokens=accounts.map((_,i)=>({id:"id"+i,token:"offline"+i,roleId:100+i}));
  const users=new Map(tokens.map((t,i)=>[t.id,Object.assign(accounts[i],{roleId:t.roleId})]));
  const send=(id,cmd,p)=>{
    calls.push([id,cmd,time.now()]);
    time.advance(latency);
    return users.get(id).send(cmd,p);
  };
  const openReadOnly=async id=>{
    assert.equal(sessions.size,0);
    calls.push([id,"open",time.now()]);
    sessions.set(id,{socket:{},sendWithPromise:(cmd,p,ms,ready)=>{assert.ok(ready());return send(id,cmd,p);}});
  };
  const deps={tokens:{value:tokens},clubPace:time.pace,tokenStatus:{value:{}},shouldStop:{value:false},
    isRunning:{value:false},batchSettings:{maxActive:12},addLog(){},env:users.get("id0").env,
    tokenStore:{getWebSocketStatus:id=>sessions.has(id)?"connected":"disconnected",
      getWebSocketClient:id=>sessions.get(id),sendMessageWithPromise:send}};
  const adapter=createScheduledTaskAdapters({deps,storage:memory(),openReadOnly,closeReadOnly:async id=>sessions.delete(id)});
  const rows=await adapter.batchClubWeeklyShop(tokens.map(t=>t.id));
  assert.equal(sessions.size,0);
  return {rows,calls,time,users,tokens};
}

test("45 号满额周购在中值间隔下每号约 10 秒，含每次 120 ms 响应，945 步不重叠",async()=>{
  const {rows,calls,time,users,tokens}=await timedWeekly(Array.from({length:45},()=>setup(267,165)),120);
  assert.equal(rows.length,45);
  assert.ok(rows.every(r=>r.status==="completed"));
  assert.equal(calls.length,945);
  for (const [i,[id,cmd,at]] of calls.entries()) {
    assert.equal(id,tokens[Math.floor(i/21)].id);
    const pos=i%21;
    assert.equal(at,Math.floor(i/21)*10000+(pos===0?0:400+(pos-1)*480));
    if (i%21===0) assert.equal(cmd,"open");
  }
  for (const u of users.values()) assert.deepEqual(u.writes,[[6,0],...Array(5).fill([1,0])]);
  assert.equal(time.now(),449640);
});

test("余额不足、已购满和只买一枚不补等，下一账号能正常满买",async()=>{
  const {rows,calls,time}=await timedWeekly([setup(0),setup(100,0,{1:5,6:1}),setup(2),setup(267)]);
  assert.deepEqual(rows.map(r=>r.status),["skipped","skipped","completed","completed"]);
  assert.deepEqual(calls.filter(([,cmd])=>cmd==="open").map(([, ,at])=>at),[0,880,2240,5040]);
  assert.deepEqual(calls.filter(([,cmd])=>cmd===buy).map(([id])=>id),["id2",...Array(6).fill("id3")]);
  assert.equal(time.now(),14560);
});

test("慢响应允许超过十秒，全部 6 笔购买仍逐笔复核，未截断或追发",async()=>{
  const {rows,calls,time}=await timedWeekly([setup(267)],700);
  assert.equal(rows[0].status,"completed");
  assert.equal(calls.length,21);
  assert.equal(time.now(),16300);
  assert.deepEqual(calls.slice(-3).map(([,cmd])=>cmd),[buy,role,shop]);
});

test("购买前停止可撤销登记，购买后 400340 则按实际命令提示并保留未核验记录",async()=>{
  for(const reason of ["stop","buy","verify"]) {
    const h=setup(267,0);
    const time=testClock({onSleep:()=>{
      if(reason==="stop" && h.storage.length) h.stopped=true;
    }});
    let attempts=0;
    const send=(cmd,p,ms,ready)=>time.pace(()=>{
      if(cmd===buy) attempts++;
      if((attempts && reason==="verify" && cmd===role) || (cmd===buy && reason==="buy"))
        throw Object.assign(new Error("server"),{code:400340});
      return h.send(cmd,p);
    },ready);
    const r=await h.run("weekly",send);
    if(reason==="stop"){
      assert.equal(attempts,0);assert.equal(r.status,"stopped");assert.equal(h.storage.length,0);
    } else {
      assert.equal(attempts,1);assert.equal(r.status,"warning");assert.equal(h.storage.length,1);
      assert.match(r.detail,/400340/);assert.ok(r.detail.includes(reason==="buy"?buy:role));
    }
  }
});
