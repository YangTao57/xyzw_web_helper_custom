import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { commonBackpackRows, normalizeBackpackRows, createPackQueue, createPackJournal, runBackpackAccount } from "../src/utils/batch/backpackOpen.js";
import { batchOpenBackpack } from "../src/utils/batch/tasksBackpackOpen.js";

const fixture = readFileSync(new URL("./fixtures/backpack-open-20261203.json", import.meta.url), "utf8");
const records = JSON.parse(fixture.trimStart()).records;
const READ = "role_getroleinfo", OPEN = "item_openpack";
const direct = (_stop, action) => action();
const immediate = async () => {};
function storage() {
  const values = new Map();
  return { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
}
function setup(stock = {}, rows = commonBackpackRows()) {
  const role = { roleId: 88, items: {} };
  for (const [id, n] of Object.entries(stock)) role.items[id] = { itemId: 0, quantity: n };
  const writes = [], log = [];
  const env = { rows, expectedRole: "88", journal: createPackJournal(storage()), pause: immediate, write: direct,
    log: (s, t) => log.push([s, t]) };
  const api = {
    onRead: () => ({ role: structuredClone(role) }),
    onWrite: args => { spend(args); return { role: { roleId: 0, items: {} }, reward: [] }; },
  };
  function spend({ itemId, number }) {
    const stack = role.items[itemId]; stack.quantity -= number;
    if (stack.quantity === 0) delete role.items[itemId];
  }
  const send = async (cmd, args) => {
    if (cmd === READ) return api.onRead();
    assert.equal(cmd, OPEN); writes.push({ ...args }); return api.onWrite(args);
  };
  return { env, role, writes, log, api, spend, run: overrides => runBackpackAccount({ ...env, send, ...overrides }) };
}
const fixed = (qty, id = 3001) => ({ name: "定量包", itemId: id, all: false, quantity: qty });
const all = id => ({ name: "普通礼包", itemId: id, all: true, quantity: 1 });

test("手动十笔直接开包协议、奖励摘要和截图库存逐项匹配", async () => {
  const items = commonBackpackRows();
  assert.deepEqual(items.map(r => r.itemId), records.map(r => r.args.itemId));
  assert.ok(items.every(r => r.all));
  const t = setup(Object.fromEntries(records.map(r => [r.args.itemId, r.args.number])));
  t.role.items[37005] = { quantity: 139 }; t.role.items[36001] = { quantity: 6 };
  t.api.onWrite = args => {
    const actual = records[t.writes.length - 1];
    assert.equal(actual.cmd, OPEN); assert.equal(actual.reply.cmd, "item_openboxresp"); assert.equal(actual.reply.code, 0);
    assert.deepEqual(args, actual.args); assert.equal(actual.recordedRewardRows, args.number);
    assert.ok(actual.reply.data.reward.length); assert.ok(!Object.hasOwn(actual.reply.data.role.items, args.itemId));
    t.spend(args); return structuredClone(actual.reply.data);
  };
  const done = await t.run();
  assert.equal(done.status, "completed");
  assert.ok(done.details.every(line => line.includes("待开 0")));
  assert.equal(t.writes.reduce((n, r) => n + r.number, 0), 2035);
  assert.deepEqual(Object.keys(t.role.items), ["36001","37005"]);
  assert.equal((await t.run()).status, "skipped"); assert.equal(t.writes.length, 10);
});

for (const [available, expected] of [[0,[]],[1,[1]],[998,[998]],[999,[999]],[1000,[999,1]],[1998,[999,999]],[2500,[999,999,502]]]) {
  test("全部开启按 999 拆批，开始库存 " + available, async () => {
    const t = setup({ 3001: available });
    assert.equal((await t.run()).status, available ? "completed" : "skipped");
    assert.deepEqual(t.writes.map(r => r.number), expected);
  });
}
test("定量超过 999、定量超过库存、自定义项依次处理，未列物品保留", async () => {
  const t = setup({ 3001: 3000, 3002: 4, 53555: 12, 444: 11 }, [fixed(1500), fixed(20,3002), fixed(7,53555)]);
  assert.equal((await t.run()).status, "completed");
  assert.deepEqual(t.writes.map(r => [r.itemId, r.number]), [[3001,999],[3001,501],[3002,4],[53555,7]]);
  assert.equal(t.role.items[3001].quantity,1500); assert.equal(t.role.items[53555].quantity,5); assert.equal(t.role.items[444].quantity,11);
});
test("本轮其他包掉落的礼包不会追加到已算好的目标", async () => {
  const t = setup({ 3001: 1, 3007: 3 });
  t.api.onWrite = args => { t.spend(args); if (args.itemId === 3001) t.role.items[3007].quantity += 8; return {}; };
  assert.equal((await t.run()).status, "completed");
  assert.deepEqual(t.writes.map(a => a.number), [1,3]); assert.equal(t.role.items[3007].quantity, 8);
});
test("配置验证保留顺序、手动数量和空清单，拒绝重复或非法行", async () => {
  assert.deepEqual(normalizeBackpackRows([]), []);
  const rows = [all("3007"), fixed("23000", 54000)]; assert.equal(normalizeBackpackRows(rows)[1].quantity,23000);
  for (const invalid of [[all(2),all("2")],[all(null)],[all(3.1)],[fixed(0)],[fixed(-1)],[fixed("1.2")],[fixed("1e7")],
    [fixed(Number.MAX_SAFE_INTEGER+1)],[{...fixed(1),name:" "}],[{...fixed(1),all:"true"}]]) {
    assert.throws(() => normalizeBackpackRows(invalid));
    const t = setup({3001:10}, invalid); let reads = 0;
    t.api.onRead = () => { reads++; throw Error("unexpected"); };
    assert.equal((await t.run()).status,"failed"); assert.equal(reads,0);
  }
});
test("不足或损坏的库存、错误角色、开包时的稀疏回包不能充当完整角色查询", async () => {
  for (const reply of [records[0].reply, {role:{roleId:80,items:{}}},{role:{roleId:88}},{role:{roleId:88,items:[]}},
    {role:{roleId:88,items:{3001:{itemId:3002,quantity:10}}}}, {role:{roleId:88,items:{3001:{}}}},
    {role:{roleId:88,items:{3001:{quantity:-10}}}}, {code:400000,role:{roleId:88,items:{}}}]) {
    const t = setup(); t.api.onRead = () => reply; assert.equal((await t.run()).status,"failed"); assert.equal(t.writes.length,0);
  }
});
test("写回执超时但库存实际扣足时只确认一次", async () => {
  const t=setup({3001:1100}); t.api.onWrite = args => { t.spend(args); throw Error("请求超时"); };
  assert.equal((await t.run()).status,"completed"); assert.deepEqual(t.writes.map(a=>a.number),[999,101]);
});
test("首次读到旧库存，下一次只读复查后确认", async () => {
  const t=setup({3001:4}); let old;
  t.api.onWrite = args => { old=structuredClone(t.role); t.spend(args); return {role:{items:{}}}; };
  t.api.onRead=()=>{const result=old || t.role; old=null; return {role:structuredClone(result)};};
  assert.equal((await t.run()).status,"completed"); assert.equal(t.writes.length,1);
});
test("成功回执但少扣，停止该号、记下在途请求，下次点击只核对", async () => {
  const t=setup({3001:1500,3002:3},[fixed(1100),all(3002)]);
  t.api.onWrite = args => { t.spend({...args,number:t.writes.length===1 ? 999 : 40}); return {code:0,role:{items:{}}}; };
  const r=await t.run(); assert.equal(r.status,"partial"); assert.equal(r.verificationRequired,true);
  assert.match(r.details.join(" "),/已确认 999，待开 101/); assert.deepEqual(t.writes.map(a=>a.number),[999,101]);
  assert.equal(t.env.journal.read(88).pending.before,501);
  const recovered=await t.run(); assert.equal(recovered.status,"warning"); assert.equal(t.writes.length,2);
  assert.match(recovered.details.join(" "),/两次库存均为 461/); assert.equal(t.env.journal.read(88),null);
});
test("定量写入后断线并重新打开，先结清旧操作，不执行新的定量", async () => {
  const t=setup({3001:100},[fixed(35)]); let available=true;
  t.api.onRead=()=>{ if (!available) throw Error("断线"); return {role:structuredClone(t.role)}; };
  t.api.onWrite=args=>{ t.spend(args); available=false; throw Error("超时"); };
  assert.equal((await t.run()).status,"warning"); available=true;
  assert.equal((await t.run()).status,"completed"); assert.equal(t.writes.length,1); assert.equal(t.role.items[3001].quantity,65);
});
test("结果不明且无扣减只读核验，恢复时两次库存变化则继续保留未决", async () => {
  const t=setup({3001:10},[fixed(4)]); t.api.onWrite=()=>{throw Error("超时");};
  assert.equal((await t.run()).status,"warning"); assert.equal(t.writes.length,1);
  let n=0; t.api.onRead=()=>({role:{roleId:88,items:{3001:{quantity:++n===1?10:9}}}});
  assert.equal((await t.run()).status,"warning"); assert.ok(t.env.journal.read(88).pending);
  t.api.onRead=()=>({role:structuredClone(t.role)});
  assert.equal((await t.run()).status,"warning"); assert.equal(t.env.journal.read(88),null); assert.equal(t.writes.length,1);
});
test("停止期间先确认正在扣除的批次，等待中的下一批零写入", async () => {
  const t=setup({3001:1100}); let stop=false;
  t.api.onWrite=args=>{t.spend(args);stop=true;return {};};
  const r=await t.run({stopped:()=>stop,write:createPackQueue({now:()=>9999,pause:immediate})});
  assert.equal(r.status,"stopped"); assert.deepEqual(t.writes.map(a=>a.number),[999]);assert.match(r.details.join(" "),/已确认 999，待开 101/);
});
test("等待轮到自己期间库存被改或停止都不发送", async () => {
  const t=setup({3001:100}); const r=await t.run({write:async (_stop,fn)=>{t.role.items[3001].quantity=1;return fn();}});
  assert.equal(r.status,"failed"); assert.equal(t.writes.length,0);
  let stop=false;const u=setup({3001:5});
  assert.equal((await u.run({write:async (_stop,fn)=>{stop=true;return fn();},stopped:()=>stop})).status,"stopped"); assert.equal(u.writes.length,0);
});
test("在途保存被拒或旧记录损坏时停止消费", async () => {
  const t=setup({3001:10});
  const j={...t.env.journal,save(){throw Error("磁盘空间不足");}};
  assert.notEqual((await t.run({journal:j})).status,"completed"); assert.equal(t.writes.length,0);
  const damaged=storage();damaged.setItem("xyzw_backpack_open_pending_v1:88",'{"version":1,"roleId":88,"rows":[],"pending":{"itemId":3001}}');
  assert.equal((await t.run({journal:createPackJournal(damaged)})).status,"failed"); assert.equal(t.writes.length,0);
});
test("单队列在前一次操作结束后等待两秒，异常和取消不会卡住其他账号", async () => {
  let time=5000, active=0, peak=0; const starts=[],ends=[];
  const write=createPackQueue({now:()=>time,pause:async ms=>{time+=ms;}});
  async function action(i) {
    peak=Math.max(peak,++active); starts.push(time); await Promise.resolve();time+=80;active--;ends.push(time);
    if(i===1)throw Error("失败");
  }
  const jobs=[0,1,2,3].map(i=>write(()=>i===2,()=>action(i)));
  const result=await Promise.allSettled(jobs);
  assert.deepEqual(result.map(v=>v.status),["fulfilled","rejected","rejected","fulfilled"]);
  assert.equal(peak,1);assert.equal(starts[1]-ends[0],2000);assert.equal(starts[2]-ends[1],2000);
});
function batchEnv(maxActive) {
  const ids=Array.from({length:15},(_,i)=>String(i+1));let active=0,peak=0;const closes=[],writes=[],alerts=[];
  const deps={ selectedTokens:{value:ids}, tokens:{value:ids.map(id=>({id,roleId:Number(id)}))},
    isRunning:{value:false}, shouldStop:{value:false}, currentRunningTokenId:{value:null}, batchSettings:{maxActive},
    disposed:()=>false, tokenStatus:{value:{}}, journal:createPackJournal(storage()),runtime:{pause:immediate,write:direct},
    acquireLease:async()=>null,releaseLease:immediate,addLog(){},message:{info:s=>alerts.push(s),warning:s=>alerts.push(s)},
    async openReadOnly(id){ if(id==="3")throw Error("离线");peak=Math.max(peak,++active);await new Promise(r=>setImmediate(r));},
    async closeReadOnly(id){active--;closes.push(id);},
    tokenStore:{async sendMessageWithPromise(id,cmd,args){ if(cmd===OPEN){writes.push([id,args.number]);return {};}
      assert.equal(cmd,READ);return {role:{roleId:Number(id),items:writes.some(w=>w[0]===id)?{}:{3001:{quantity:Number(id)}}}};}},
  };
  return {deps,writes,closes,alerts,peak:()=>peak};
}
for(const max of [1,9])test("15 个账号分别定量、连接失败隔离，配置并发 " + max, async()=>{
  const t=batchEnv(max); const result=await batchOpenBackpack(t.deps,[fixed(4)]);
  assert.equal(result.filter(r=>r.status==="failed").length,1);
  // The four-or-fewer accounts have exact deductions. The intentionally wrong deduction in larger accounts is flagged.
  assert.equal(result.filter(r=>r.status==="completed").length,3);assert.equal(result.filter(r=>r.status==="warning").length,11);
  assert.equal(t.peak(),Math.min(2,max));assert.equal(t.closes.length,14);
  assert.deepEqual(t.writes.map(([id,n])=>[Number(id),n]).sort((a,b)=>a[0]-b[0]),t.deps.tokens.value.filter(t=>t.id!=="3").map(t=>[t.roleId,Math.min(4,t.roleId)]));
  assert.equal(t.deps.isRunning.value,false);assert.ok(t.alerts.length);
});
test("同角色重复导入只处理一次，清单有重复 ID 时连接数为零",async()=>{
  const t=batchEnv(2); t.deps.selectedTokens.value=["1","2","2"]; t.deps.tokens.value[1].roleId=1;
  let available=10;
  t.deps.tokenStore.sendMessageWithPromise=async(id,cmd,args)=>{if(cmd===OPEN){available-=args.number;t.writes.push(id);return {};}return {role:{roleId:1,items:{3001:{quantity:available}}}};};
  const result=await batchOpenBackpack(t.deps,[fixed(4)]); assert.deepEqual(result.map(r=>r.status).sort(),["completed","skipped"]);assert.equal(available,6);
  const u=batchEnv(2);await assert.rejects(batchOpenBackpack(u.deps,[fixed(1),fixed(3)]),/重复/);assert.equal(u.peak(),0);
});

test("实录别名的序号优先，无序号排除混合请求，常规积分宝箱映射保留，开包超时撤销待发项", async () => {
  const mock = id => id==="@/stores/cache" ? "export const $CacheManager={}" : id.endsWith("/logger.js")
    ? "export const wsLogger={},gameLogger={}" : id.endsWith("/bonProtocol.js") ? "export const bonProtocol={},g_utils={}" : null;
  const hook=registerHooks({resolve(id,ctx,next){ const code=mock(id);return code?{url:"data:text/javascript,"+encodeURIComponent(code),shortCircuit:true}:next(id,ctx);}});
  let ws;try {ws=await import("../src/utils/xyzwWebSocket.js");}finally{hook.deregister();}
  const args=records[0].args;
  assert.deepEqual(ws.registerDefaultCommands(new ws.CommandRegistry()).build(OPEN,0,7,args).body,args);
  function match(wire,commands) {
    const hits=[];const c=Object.create(ws.XyzwWebSocketClient.prototype);c.promises={};
    commands.forEach((cmd,i)=>{c.promises[i+7]={originalCmd:cmd,resolve:()=>hits.push(cmd),reject:e=>{throw e;}};});
    c._handlePromiseResponse({...wire,rawData:structuredClone(wire.rawData)});
    return hits;
  }
  const packet={cmd:records[0].reply.cmd,code:0,rawData:records[0].reply.data};
  assert.deepEqual(match({...packet,resp:7},[OPEN,"item_openbox"]),[OPEN]);
  assert.deepEqual(match(packet,[OPEN]),[OPEN]); assert.deepEqual(match(packet,[OPEN,READ]),[]);
  assert.deepEqual(match({...packet,resp:40},[OPEN]),[]);assert.deepEqual(match(packet,[OPEN,"item_openbox"]),[]);
  assert.deepEqual(match({...packet,rawData:{role:{}}},[OPEN]),[]);assert.deepEqual(match(packet,["item_openbox"]),["item_openbox"]);
  assert.deepEqual(match(packet,["item_batchclaimboxpointreward"]),["item_batchclaimboxpointreward"]);
  assert.deepEqual(match({...packet,cmd:"item_openpackresp"},[OPEN]),[OPEN]);
  const c=Object.create(ws.XyzwWebSocketClient.prototype);
  Object.assign(c,{connected:true,socket:{readyState:1},seq:3,promises:{},sendQueue:[]});
  await assert.rejects(c.sendWithPromise(OPEN,args,5),/超时/);assert.deepEqual(c.sendQueue,[]);assert.deepEqual(c.promises,{});
});
test("完整库存读到 200400 只退避读请求，业务拒绝和角色混淆不算完成", async () => {
  const t=setup({3001:10}); let reads=0;const sleeps=[];
  t.api.onRead=()=>++reads<3 ? {code:200400} : {role:structuredClone(t.role)};
  assert.equal((await t.run({pause:async ms=>sleeps.push(ms)})).status,"completed");
  assert.ok(sleeps.includes(5000) && sleeps.includes(10000));assert.equal(t.writes.length,1);
  const u=setup({3001:4});u.api.onWrite=()=>{throw Object.assign(new Error("服务器拒绝"),{code:400340});};
  assert.equal((await u.run()).status,"failed");assert.equal(u.writes.length,1);assert.equal(u.env.journal.read(88),null);
  const v=setup({3001:4});v.api.onWrite=args=>{v.spend(args);return {code:400340};};
  assert.equal((await v.run()).status,"warning"); assert.equal((await v.run()).status,"warning");assert.equal(v.writes.length,1);
  for(const data of [{cmd:"item_openboxresp"}, {__dreamDiagnostic:{responseCmd:"role_getroleinforesp",requestSeq:10,resp:8}}]) {
    const w=setup({3001:4});w.api.onRead=()=>({...data,role:structuredClone(w.role)});
    assert.equal((await w.run()).status,"failed");assert.equal(w.writes.length,0);
  }
});
test("两次开包之间刷新且没有在途请求时，本次只列上次进度",async()=>{
  const t=setup({3001:1000});let turns=0;
  const r=await t.run({write:(_stop,go)=>{if(++turns===2)throw Error("模拟页面中断");return go();}});
  assert.equal(r.status,"partial");assert.equal(t.env.journal.read(88).pending,null);
  const next=await t.run();assert.equal(next.status,"partial");assert.match(next.details.join(" "),/已确认 999，待开 1/);
  assert.equal(t.writes.length,1);assert.equal(t.env.journal.read(88),null);
});
