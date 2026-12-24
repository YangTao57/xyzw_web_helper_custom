import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ref, watch } from "vue";
import { giftQuota, giftRoleId, recipientFrom, runLegacyGiftBatch, resolveGiftReview } from "../src/utils/batch/legacyGift.js";
import { createTasksLegacy } from "../src/utils/batch/tasksLegacy.js";

function setup(stock = [30, 80]) {
  const sent = [], closed = [], released = [], logs = [], commands = [];
  const records = new Map();
  const names = stock.map((_, i) => "acct-" + i);
  const users = Object.fromEntries(names.map((id, i) => [id, { id, roleId: 100 + i, qty: stock[i] }]));
  const deps = {
    tokens: ref(Object.values(users)), selectedTokens: ref(names), tokenStatus: ref({}),
    isRunning: ref(false), shouldStop: ref(false), currentRunningTokenId: ref(null),
    recipientIdInput: ref(11), recipientInfo: ref({ roleId: 11 }), securityPassword: ref("fixture-only"),
    giftQuantity: ref(20), giftAll: ref(false), batchSettings: { receiverId: "11", password: "fixture-only" },
    message: { warning: m => logs.push(m) }, addLog: row => logs.push(row.message),
    giftStorage: { getItem: k => records.get(k) ?? null, setItem: (k,v) => records.set(k,v), removeItem: k => records.delete(k) },
    giftMutex: async (_, fn) => fn(),
    ensureConnection: async () => {}, releaseConnectionSlot: id => released.push(id),
    tokenStore: {
      closeWebSocketConnectionAsync: async id => closed.push(id),
      sendGetRoleInfo: async id => ({ role: { roleId: users[id].roleId, vip: 5, items: { 37007: { quantity: users[id].qty } } } }),
      sendMessageWithPromise: async (id, cmd, args) => {
        commands.push(cmd);
        if (cmd === "legacy_getinfo") return deps.state || { roleLegacy: { sendItemCnt: 0 } };
        if (cmd === "rank_getroleinfo") return { roleInfo: { roleId: deps.recipient ?? args.roleId } };
        if (cmd === "role_commitpassword") {
          deps.beforeSend?.();
          return { role: { statistics: { "que:wh:tm": 1 } } };
        }
        if (cmd === "legacy_sendgift") {
          sent.push([id, args.itemCnt, args.targetId]);
          if (deps.simulate) return deps.simulate(id, args);
          users[id].qty -= args.itemCnt;
          return { code: 0 };
        }
        throw Error("unexpected");
      },
    },
  };
  const run = createTasksLegacy(deps).batchLegacyGiftSendEnhanced;
  return { deps, run, users, sent, closed, released, logs, commands, records };
}

test("赠送额度保留真零，不把无计数、领取状态不明或充值当作无限额", () => {
  const check = (state, vip = 5) => giftQuota({ vip, recharge: 999999 }, { roleLegacy: state });
  assert.equal(check({}).remaining, null);
  assert.equal(check({ sendGiftCnt: 2 }).remaining, null);
  assert.equal(check({ sendItemCnt: 0, sendGiftCnt: 5 }).remaining, 500);
  assert.equal(check({ sendItemCnt: 0, legacyGiftLimit: 0 }).remaining, 0);
  assert.equal(check({ sendItemCnt: 0, legacyGiftLimit: "bad" }).remaining, null);
  assert.equal(check({ sendItemCnt: 0, giftTaskClaim: [1,1,"1",88] }).remaining, 1000);
  assert.equal(check({ sendItemCnt: 30, giftTaskClaim: { 1: false, 4: true } }, 10).remaining, 1570);
  assert.equal(check({ sendItemCnt: 0 }, 4).remaining, 0);
  assert.equal(check({ sendItemCnt: 2 }, 19).remaining, null);
  assert.equal(check({ sendItemCnt: -1 }).remaining, null);
  assert.equal(check({ sendItemCnt: 0, giftTaskClaim: [1] }, 0).remaining, 50);
  for (const v of ["1e3","",0,1.1,Infinity,true,Number.MAX_SAFE_INTEGER+1]) assert.equal(giftRoleId(v), null);
});

test("定时 30、80 张并发及反向场景按角色独立结算，名额按 ID 释放", async () => {
  for (const amounts of [[30,80],[80,30]]) {
    const f = setup(amounts);
    f.deps.selectedTokens.value.push("acct-0");
    assert.deepEqual((await f.run(true)).map(r => r.status), ["completed","completed"]);
    assert.deepEqual(f.sent.sort(), [["acct-0",amounts[0],11],["acct-1",amounts[1],11]]);
    assert.deepEqual(f.closed.sort(), ["acct-0","acct-1"]);
    assert.deepEqual(f.released.sort(), ["acct-0","acct-1"]);
    assert.equal(f.records.size, 0);
    assert.equal(f.deps.isRunning.value, false);
  }
});

test("指定数量超限不截短，全部模式按 5 张或 9999 张封顶，额度未知不写", async () => {
  for (const [stock, state, all, expected] of [
    [150, { sendItemCnt: 495 }, false, 0], [150, { sendItemCnt: 495 }, true, 5],
    [19, { sendItemCnt: 0 }, false, 0], [20, { sendItemCnt: 0 }, false, 20],
    [15000, { sendItemCnt: 0, legacyGiftLimit: 999999999 }, true, 9999],
    [150, {}, true, 0], [0, { sendItemCnt: 1 }, true, 0],
  ]) {
    const f = setup([stock]);
    f.deps.state = { roleLegacy: state };
    f.deps.giftAll.value = all;
    await f.run(false);
    assert.deepEqual(f.sent.map(r => r[1]), expected ? [expected] : []);
    if (!expected) assert.ok(!f.commands.includes("role_commitpassword"));
  }
});

test("赠送超时、回读无变化和回读断线均保留未决，不自动重发，人工解除单独完成", async () => {
  for (const scenario of ["timeout","no delta","read failure"]) {
    const f=setup([100]);
    f.deps.simulate = async () => {
      if (scenario === "timeout") throw Error("fixture-only");
      if (scenario === "read failure") f.deps.tokenStore.sendGetRoleInfo = async () => { throw Error("disconnect"); };
      return {};
    };
    const read = f.deps.tokenStore.sendGetRoleInfo;
    const [row] = await f.run(true);
    assert.equal(row.verificationRequired,true);
    assert.equal(row.status,"warning");
    f.deps.tokenStore.sendGetRoleInfo = read;
    await f.run(true);
    assert.equal(f.records.size,1);
    assert.doesNotMatch([...f.records.values(), ...f.logs].join(" "), /fixture-only/);
    f.deps.confirmGiftReview = () => true;
    assert.equal((await f.run(false))[0].status,"warning");
    const [preview] = await runLegacyGiftBatch(f.deps,false,true);
    assert.equal((await resolveGiftReview(preview.review,f.deps)).status,"skipped");
    assert.equal(f.records.size,0);
    assert.equal(f.sent.length,1);
    assert.equal(f.released.length,4);
  }
});

test("输入、预览、回包、发送角色、停止状态、密码和落盘逐项拦截错送", async () => {
  for (const change of [
    d => { d.recipientIdInput.value = 22; }, d => { d.recipient = 22; },
    d => { d.tokens.value = [{ id:"acct-0", roleId:700 }]; },
    d => { d.beforeSend = () => { d.recipientIdInput.value = 22; }; },
    d => { d.beforeSend = () => { d.shouldStop.value = true; }; },
    d => { d.giftStorage.setItem = () => { throw Error("quota"); }; },
    d => { d.securityPassword.value = ""; }, d => { d.giftQuantity.value = 1.5; },
    d => { d.state = { roleLegacy:{roleId:999,sendItemCnt:0} }; },
  ]) {
    const f=setup([100]);
    change(f.deps);
    await f.run(false);
    assert.equal(f.sent.length,0);
    assert.equal(f.records.size,0);
    assert.equal(f.closed.length,f.released.length);
    assert.equal(f.deps.isRunning.value,false);
  }
});

test("接收者 11 → 22 → 11 的迟到查询不能恢复预览，查询结束释放名额", async () => {
  const vue=readFileSync(new URL("../src/views/BatchDailyTasks.vue",import.meta.url),"utf8");
  const f=setup([100]);
  let complete;
  const response = new Promise(r=>{complete=r;});
  f.deps.tokenStore.sendMessageWithPromise = () => response;
  const deps={ ...f.deps, ref, watch, recipientFrom, giftRoleId, scheduledExecutionActive:ref(false), resetAvatarState(){} };
  const read=(start,end)=>vue.slice(vue.indexOf(start),vue.indexOf(end,vue.indexOf(start)));
  const body=read("const showLegacyGiftModal = ref(false);","// 头像加载状态")+read("const queryRecipientInfo = async","const confirmLegacyGift = async");
  const names=Object.keys(deps).filter(k=>!["recipientInfo","recipientIdInput","giftAll","giftQuantity","securityPassword"].includes(k));
  const api=new Function(...names,body+";return {recipientInfo,recipientIdInput,queryRecipientInfo};")(...names.map(k=>deps[k]));
  api.recipientIdInput.value=11;
  const responseTask=api.queryRecipientInfo();
  await Promise.resolve();
  api.recipientIdInput.value=22;
  api.recipientIdInput.value=11;
  complete({roleInfo:{roleId:11}});
  await responseTask;
  assert.equal(api.recipientInfo.value,null);
  assert.deepEqual(f.released,["acct-0"]);
});

test("只查可赠数量无需密码、预览或目标，既不验密也不发送",async()=>{
  const f=setup([150]);
  f.deps.securityPassword.value="";
  f.deps.recipientInfo.value=null;
  f.deps.recipientIdInput.value="";
  f.deps.state={roleLegacy:{sendItemCnt:495}};
  const [row]=await runLegacyGiftBatch(f.deps,false,true);
  assert.match(row.details[0],/库存 150.*本赛季已送 495.*剩余额度 5.*最多可赠 5/);
  assert.deepEqual(f.commands,["legacy_getinfo"]);
  assert.equal(f.sent.length,0);
  assert.equal(f.records.size,0);
});

// 历史脱敏回包用于校准领取表结构。下方三个场景的库存和计数取自用户截图、日志。
// 中间角色的 VIP、已领表及右侧角色的特权字段为构造值，并非当次抓包。
const asOf = Date.parse("2026-12-24T09:46:49+08:00");
const seasonStart = Date.parse("2026-12-18T12:00:00+08:00");
const fullClaim = { 1: 3, 2: 5, 3: 8, 4: 1, 5: 10 };
const privilege = (when = seasonStart / 1000, cents = 3000) => ({
  statistics: { "legacy:charge": cents }, statisticsTime: { "legacy:charge": when },
});
function scenario(stock, role, state) {
  const f = setup([stock]);
  f.deps.giftNow = () => asOf;
  f.deps.state = { roleLegacy: { scheduleId: 13, ...state } };
  const read = f.deps.tokenStore.sendGetRoleInfo;
  f.deps.tokenStore.sendGetRoleInfo = async id => ({ role: { ...(await read(id)).role, ...role } });
  return f;
}

test("领取表采用正值任务 ID，每项只加一次，进度与未领记录不会抬高上限", () => {
  const check = (vip, claim) => giftQuota({vip}, {roleLegacy:{sendItemCnt:0, giftTask:fullClaim, giftTaskClaim:claim}}, asOf);
  assert.equal(check(11,fullClaim).limit,10000);
  assert.equal(check(1,{1:3,2:5,3:8}).limit,540);
  assert.equal(check(11,{1:0,2:-1,3:"0",4:false,5:null}).limit,1000);
  assert.equal(check(11,{1:"3",2:"5",3:"8",4:true,5:10,6:1}).limit,10000);
  assert.equal(check(11,undefined).limit,1000);
  assert.equal(check(11,[1,1,"1",2,3,4,5]).limit,10000);
  assert.equal(check(2,fullClaim).limit,1800);
  assert.equal(check(3,{1:3,2:5,3:8,4:1}).limit,1800);
});

test("三个现场场景在只查、手动全部、定时全部中均按 470、0、460 分流", async () => {
  for (const [stock,role,state,remaining,amount] of [
    [470,{vip:11,...privilege(1780632000)},{sendItemCnt:5495,giftTaskClaim:fullClaim},/赛季上限 10000，剩余额度 4505/,470],
    [10403,{vip:2},{sendItemCnt:1800,giftTaskClaim:fullClaim},/赛季上限 1800，剩余额度 0/,0],
    [460,{vip:11,...privilege()},{sendItemCnt:419576,sendGoldLegacyCnt:0,giftTaskClaim:fullClaim},/赛季残卷不限量/,460],
  ]) {
    for (const scheduled of [false,true]) {
      const f=scenario(stock,role,state);
      const [row]=await runLegacyGiftBatch(f.deps,false,true);
      const line=row.details[0];
      assert.match(line,remaining);
      assert.ok(line.includes(`本赛季已送 ${state.sendItemCnt}`));
      assert.ok(line.includes(`最多可赠 ${amount} 张`));
      assert.doesNotMatch(line,/今日已送|legacy:charge|1780632000|999999999/);
      assert.deepEqual(f.commands,["legacy_getinfo"]);
      f.deps.giftAll.value=true;
      const [final]=await f.run(scheduled);
      assert.equal(final.status, amount ? "completed" : "skipped");
      assert.deepEqual(f.sent.map(r=>r[1]),amount?[amount]:[]);
      if (!amount) assert.ok(!f.commands.includes("role_commitpassword"));
      assert.equal(f.records.size,0);
    }
  }
});

test("本季起点、秒和毫秒可识别，上一季末、未来时间、无期号和不足档位不认作无限",()=>{
  const check=(role,fields={})=>giftQuota({vip:11,...role},
    {roleLegacy:{sendItemCnt:419576,scheduleId:13,...fields}},asOf);
  assert.equal(check(privilege()).unlimited,true);
  assert.equal(check(privilege(seasonStart)).unlimited,true);
  assert.equal(check(privilege(asOf-3000,8800)).unlimited,true);
  for (const res of [check(privilege((seasonStart-1000)/1000)),check(privilege(asOf+1)),
    check(privilege(0)),check(privilege(seasonStart,2999)),check(privilege(),{scheduleId:12}),
    check(privilege(),{scheduleId:null}),check({}),check({statistics:{"legacy:charge":15800}})]) {
    assert.equal(res.unlimited,false);
    assert.equal(res.remaining,null);
    assert.ok(res.reason);
  }
});

test("明确额度和特权回包优先，冲突时不尝试赠送。无限仍受单次 9999 和指定数量约束",async()=>{
  const explicit=giftQuota({vip:11,...privilege()},{roleLegacy:{sendItemCnt:5,legacyGiftLimit:10}},asOf);
  assert.equal(explicit.remaining,5);
  assert.equal(explicit.unlimited,false);
  for (const fields of [{giftUnlimited:true},{giftUnlimited:1},{legacyGiftLimit:999999999}]) {
    const f=scenario(10500,{}, {sendItemCnt:419576,...fields});
    await f.run(true);
    assert.equal(f.sent[0][1],9999);
  }
  const fixed=scenario(460,privilege(),{sendItemCnt:419576});
  await fixed.run(false);
  assert.equal(fixed.sent[0][1],20);
  for (const fields of [{},{giftUnlimited:false},{giftUnlimited:1,legacyGiftLimit:10000},
    {giftUnlimited:0,legacyGiftLimit:999999999},{legacyGiftLimit:"invalid"},{giftUnlimited:"invalid"}]) {
    const f=scenario(460,{vip:11},{sendItemCnt:419576,giftTaskClaim:fullClaim,...fields});
    const [row]=await f.run(true);
    assert.equal(row.status,"warning");
    assert.match(row.details[0],/待核实/);
    assert.doesNotMatch(row.details[0],/剩余额度 0|最多可赠 0/);
    assert.deepEqual(f.commands,["legacy_getinfo"]);
  }
});

test("只查不缓存无限资格，实际发送重新核验。预检后跨赛季撤销本次占位并禁止写入",async()=>{
  const f=scenario(460,privilege(),{sendItemCnt:419576});
  await runLegacyGiftBatch(f.deps,false,true);
  f.deps.state.roleLegacy.scheduleId=12;
  await f.run(true);
  assert.equal(f.sent.length,0);
  const changed=scenario(460,privilege(),{sendItemCnt:419576});
  let n=0;
  changed.deps.giftNow=()=>n++===0?asOf:seasonStart+28*86400000;
  const [row]=await changed.run(true);
  assert.match(row.details[0],/已跨功法赛季/);
  assert.equal(changed.sent.length,0);
  assert.equal(changed.records.size,0);
});
