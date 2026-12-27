import { openClubSession } from "../src/utils/batch/clubRequestPacer.js";
import { testClock } from "./helpers/clubTestClock.js";
import { warGuessChannel, runWarGuessRewards } from "../src/utils/batch/warGuessRewards.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canCheer, loadWarGuessDates, warGuessDates, warGuessWindow } from "../src/utils/batch/warGuessSchedule.js";

const schedule = {
  a: { legionWarType: 2, serverDate: "2026/12/27" },
  b: { legionWarType: 2, serverDate: "2026/11/29" },
  c: { legionWarType: 1, serverDate: "2026/11/22" },
  d: { legionWarType: 2, serverDate: "2026/02/30" },
};
const dates = warGuessDates(schedule);
const end = Date.parse("2026-11-29T19:55:00+08:00");
const response = data => ({ ok: true, json: async () => data });

test("月赛以官方类型2日期为准，支持第五个周日，北京时间零点开放，19:55整关闭", () => {
  assert.deepEqual(dates, ["2026/11/29", "2026/12/27"]);
  const start = Date.parse("2026-11-28T16:00:00Z");
  for (const t of [start - 7 * 86400000, start - 1, end, end + 1]) {
    assert.equal(warGuessWindow(dates,t).open,false);
    assert.equal(canCheer(end,t),false);
  }
  for (const t of [start,end-1]) {
    assert.equal(warGuessWindow(dates,t).closesAt,end);
    assert.equal(canCheer(end,t),true);
  }
  assert.equal(canCheer(undefined),false);
  assert.equal(warGuessWindow([],start).open,false);
});

test("月赛只缓存已校验的赛程，新版本失败不复用旧赛程，同版本可重试", async () => {
  let version = "v1", config = { LegionScheduleConf: schedule };
  const calls = [];
  const request = async url => {
    calls.push(url);
    return url.endsWith("/version.json") ? response({version}) : response(config);
  };
  const read = () => loadWarGuessDates(undefined,request,testClock().pace);
  assert.deepEqual(await read(),dates);
  assert.deepEqual(await read(),dates);
  assert.equal(calls.length,3);
  version = "../other";
  await assert.rejects(read(),/版本/);
  assert.equal(calls.length,4);
  version = "v2";
  config = {};
  await assert.rejects(read(),/日期/);
  config = { LegionScheduleConf: { a:schedule.a } };
  assert.deepEqual(await read(),["2026/12/27"]);
  await assert.rejects(loadWarGuessDates(undefined,async()=>({ok:false}),testClock().pace),/失败/);
});

// 直接运行实际助威执行器，只替换时钟、连接和游戏回包。
const read = path => readFileSync(new URL("../src/"+path,import.meta.url),"utf8");
const source = read("utils/batch/tasksHangUp.js").replace(/^import\s[\s\S]*?from\s*["'][^"']+["'];\s*/gm,"")
  .replace("export function createTasksHangUp","function createTasksHangUp");
async function run(expire, ranks = [{id:123,guessNum:17}]) {
  let now = expire === "before" ? end : end-1;
  class Clock extends Date { static now() { return now; } }
  const factory = new Function("openClubSession","canCheer","warGuessChannel","runWarGuessRewards",source+";return createTasksHangUp;")(openClubSession,deadline=>canCheer(deadline,Clock.now()),warGuessChannel,runWarGuessRewards);
  const calls = [], status = {}, stops = { value:false };
  const { batchWarGuessCheer } = factory({
    clubPace: testClock().pace,
    selectedTokens:{value:["a"]}, tokens:{value:[{id:"a",name:"A"}]}, tokenStatus:{value:status},
    warGuessRuntime:{sleep:async()=>{}},isRunning:{},shouldStop:stops,currentRunningTokenId:{},addLog:()=>{},
    message:{success(){},warning(){}},
    ensureConnection:async()=>{calls.push("connect"); if(expire==="connect") now=end;},
    releaseConnectionSlot:()=>calls.push("release"),
    tokenStore:{
      closeWebSocketConnection:()=>calls.push("close"),
      sendMessageWithPromise:async(_,cmd,params)=>{
        calls.push(cmd);
        if(cmd===expire) now=end;
        if(expire==="stop") stops.value=true;
        if(cmd==="role_getroleinfo") return {role:{roleId:9,legionId:8,items:{}}};
        if(cmd==="mail_getlist") return {list:[],left:0};
        if(cmd==="warguess_startguess") {
          assert.deepEqual(params,{guessCoin:3,legionId:123});
          return {guessLegion:{guessNum:20}};
        }
        return {list:ranks};
      },
    },
  });
  await batchWarGuessCheer(123,20,expire==="unknown"?undefined:end);
  return {calls,status};
}
test("月赛未核验或已截止时不占槽，排队、领拍手器及读榜期间截止或手动停止不再提交", async () => {
  for(const when of ["before","unknown"]) assert.deepEqual((await run(when)).calls,[]);
  const stages=["connect","warguess_getguesscoinreward","warguess_getrank"];
  for(const [i,when] of stages.entries()) {
    const r=await run(when);
    assert.deepEqual(r.calls,[...stages.slice(0,i+1),"close","release"]);
    assert.equal(r.status.a,"skipped");
  }
  assert.equal((await run("stop")).calls.includes("warguess_startguess"),false);
});
test("月赛榜单无法核对或已满时不提交，有效时按剩余数量发一次",async()=>{
  for(const ranks of [null,[],[{} ,{guessNum:-1}],[{guessNum:20}]]) {
    assert.equal((await run("",ranks)).calls.includes("warguess_startguess"),false);
  }
  const result=await run("");
  assert.equal(result.calls.filter(cmd=>cmd==="warguess_startguess").length,1);
  assert.equal(result.status.a,"completed");
  assert.ok(result.calls.indexOf("mail_getlist") > result.calls.indexOf("warguess_startguess"));
  const full = await run("", [{guessNum:20}]);
  assert.ok(full.calls.includes("mail_getlist"));
});

test("页面仅在打开月赛弹窗时读取，关闭弹窗或其他批量任务开始后，不继续建连或读榜", async () => {
  const vue = read("views/BatchDailyTasks.vue");
  const script=vue.slice(vue.indexOf("const warGuessBusy ="),vue.indexOf("// Settings Modal State"));
  for(const action of ["close","busy","error","inactive","valid"]) {
    let loadCount=0, connections=0, ranks=0, release;
    const pending=new Promise(resolve=>{release=resolve;});
    const ref=value=>({value});
    const deps={
      paceClubRequest: testClock().pace,
      ref,computed:fn=>({get value(){return fn();}}),watch(){},onBeforeUnmount(){},
      isRunning:ref(false),autoExecutionActive:ref(false),scheduledExecutionActive:ref(false),
      selectedTokens:ref(["a"]),tokens:ref([{name:"A",id:"a"}]),
      selectedWarGuessLegionId:ref(null),warGuessList:ref([]),showWarGuessModal:ref(false),warGuessLoading:ref(false),
      tokenStore:{getWebSocketStatus(){connections++;return "connected";},
        async sendMessageWithPromise(){ranks++;return {list:[{id:1}]};}},
      addLog(){},canCheer:t=>canCheer(t,end-1),warGuessWindow:d=>warGuessWindow(d,end-1),
      async loadWarGuessDates(){loadCount++;await pending;if(action==="error")throw Error();return action==="inactive"?[]:dates;},
      setTimeout:()=>1,clearTimeout(){},
    };
    const ui=new Function(...Object.keys(deps),script+";return {openWarGuessModal,resetWarGuess,warGuessState};")(...Object.values(deps));
    assert.equal(loadCount,0);
    ui.openWarGuessModal();
    assert.equal(loadCount,1);
    if(action==="close") ui.resetWarGuess();
    if(action==="busy") deps.scheduledExecutionActive.value=true;
    release();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(connections,action==="valid"?1:0);
    assert.equal(ranks,action==="valid"?1:0);
    if(action==="error") assert.match(ui.warGuessState.value.tip,/刷新/);
  }
});
