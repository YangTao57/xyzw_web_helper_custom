import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createScheduleBook, minuteKey } from "../src/utils/batch/scheduleClaim.js";
const { registerHooks } = await import('node:module');
const loggerHook = registerHooks({ resolve(specifier, context, next) {
  if (specifier.endsWith('/logger.js')) return { url: 'data:text/javascript,' + encodeURIComponent(
    'const log=new Proxy({}, {get:()=>()=>{}}); export {log as wsLogger, log as gameLogger};'), shortCircuit: true };
  return next(specifier, context);
} });
const { createSaltTestSlotQueue } = await import('../src/utils/batch/tasksSaltTest.js');
loggerHook.deregister();
import { createConnectionSlots } from "../src/utils/batch/connectionSlots.js";

const sample = () => ({ id:"s1", enabled:true, name:"晚上八点进入盐场", runType:"daily", runTime:"20:00",
  selectedTokens:Array.from({length:15},(_,i)=>String(i+1)), selectedTasks:["batchSaltTest"] });
const at = (month=12,min=0) => new Date(2026,month-1,23,20,min,0);
const record = "xyzw_schedule_minute_v2:s1";
const vue = readFileSync(new URL("../src/views/BatchDailyTasks.vue",import.meta.url),"utf8");
const body = (a,b) => vue.slice(vue.indexOf(a),vue.indexOf(b,vue.indexOf(a)));

function harness() {
  const data = new Map([["scheduledTasks",JSON.stringify([sample()])]]);
  const storage = {getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value)};
  const pending = new Map();
  const locks = {request:(key,options,fn)=>{
    assert.equal(options.mode,"exclusive");
    const p=(pending.get(key)||Promise.resolve()).then(()=>fn());
    pending.set(key,p.catch(()=>{}));return p;
  }};
  const env={localStorage:storage,navigator:{locks}};
  return {data,env,storage,book:createScheduleBook(env),other:createScheduleBook(env)};
}

test("同源两页在 20:00 反复轮询，仅一个队列项，原盐场队列 15 号峰值并发 5", async () => {
  const {data,book,other}=harness();
  const queue=[];
  const make=scheduleBook=>new Function("scheduleBook","enqueueScheduledTask","addLog",
    "let schedulesDisposed=false,lastTaskExecution=null;"+body("const claimScheduledTask =","// Start the scheduler\n")+"return claimScheduledTask;")(
    scheduleBook,(task,key,run)=>queue.push({task,key,run}),row=>{throw Error(row.message);});
  const pages=[make(book),make(other)];
  await Promise.all(Array.from({length:12},(_,i)=>pages[i%2](sample(),at())));
  assert.equal(queue.length,1);
  assert.equal(queue[0].key,"s1_202612232000");
  assert.equal(JSON.parse(data.get(record)).status,"queued");
  const slots=createConnectionSlots();
  const slotQueue=createSaltTestSlotQueue(slots,()=>5,id=>slots.release(id));
  const signal=new AbortController().signal;
  let peak=0;
  await Promise.all(queue[0].task.selectedTokens.map(async id=>{
    await slotQueue.acquire(id,signal);
    peak=Math.max(peak,slots.active);
    await new Promise(r=>setImmediate(r));
    slotQueue.release(id);
  }));
  assert.equal(peak,5); assert.equal(slots.active,0);
});

test("完整年月日和分钟，跨月同日可再执行，回拨不重放，旧标记只迁移一次", async () => {
  const {data,book}=harness();
  assert.equal(minuteKey(at(1,5)),"202601232005");
  const first=await book.claim(sample(),at(11));
  assert.ok(first);
  const second=await book.claim(sample(),at(12));
  assert.ok(second);
  assert.equal(await first.update("completed"),false);
  assert.equal(await book.claim(sample(),at(11)),null);
  assert.equal(await book.claim(sample(),at(12)),null);
  await second.update("unknown");
  assert.equal(JSON.parse(data.get(record)).status,"unknown");
  assert.equal(await book.claim(sample(),at(12)),null);
  const old=harness();
  old.data.set("lastTaskExecution_s1","s1_23_20_0");
  assert.equal(await old.book.claim(sample(),at(11)),null);
  assert.ok(await old.book.claim(sample(),at(12)));
});

test("排队后停用、删除、改账号、改步骤、卸载均失效，其他任务编辑与运行态字段不影响此项",async()=>{
  const {data,book}=harness();
  let alive=true;
  const task=sample();
  const ticket=await book.claim(task,at(),()=>alive);
  task.selectedTokens.length=0;
  ticket.task.connectedTokens=["1"];
  assert.equal(ticket.task.selectedTokens.length,15);
  for (const tasks of [[{...sample(),enabled:false}],[],[{...sample(),selectedTokens:["3"]}],
    [{...sample(),selectedTasks:["startBatch"]}]]) {
    data.set("scheduledTasks",JSON.stringify(tasks));
    assert.equal(ticket.current(),false);
  }
  data.set("scheduledTasks",JSON.stringify([{...sample(),connectedTokens:[]},{...sample(),id:"s2"}]));
  assert.equal(ticket.current(),true);
  alive=false;assert.equal(ticket.current(),false);
});

test("真实页面执行器在等待、抢占或检查依赖时配置变化，不进入业务步骤",async()=>{
  for (const stage of ["waiting","preempt","dependency","start"]) {
    let valid=stage!=="waiting",ran=0,cancelled=0,leases=0;
    const deps={
      isRunning:{value:false}, scheduledExecutionActive:{value:false}, shouldStop:{value:false},
      tokens:{value:[{id:"1"}]}, selectedTokens:{value:[]}, tokenStore:{closeWebSocketConnectionAsync:async()=>{}},
      createBottleTaskContext:()=>({}),addLog:()=>{},
      createScheduledReportCollector:()=>({markPending(){},markTask(){},snapshot(){return {entries:[]};},finish(){return {};} }),
      acquireTaskPreemption:async()=>{leases++;if(stage==="preempt")valid=false;return {};},
      verifyTaskDependencies:async()=>{if(stage==="dependency")valid=false;return true;},
      resolveScheduledTaskFunction:()=>async()=>{ran++;}, availableTasks:[],
      enqueuePushPlusNotification:async()=>({status:"disabled"}),
    };
    const run=new Function(...Object.keys(deps),body("const executeScheduledTask =","// 注: boxTypeOptions")+"return executeScheduledTask;")(...Object.values(deps));
    await run(sample(),{scheduled:true,isCurrent:()=>valid,onCancel:()=>{cancelled++;},onStart:async()=>{valid=false;}});
    assert.equal(ran,0); assert.equal(cancelled,1);
    assert.equal(leases,stage==="waiting"?0:1);
    assert.equal(deps.scheduledExecutionActive.value,false);
  }
});

test("两个旧编辑窗口只有一个可保存，禁止写回 connectedTokens，坏存储和缺锁均停止",async()=>{
  const {env,book,other,data}=harness();
  const before=book.read().raw;
  const edits=await Promise.all([book.save([{...sample(),name:"A",connectedTokens:["1"]}],before),
    other.save([{...sample(),name:"B"}],before)]);
  assert.equal(edits.filter(Boolean).length,1);
  assert.doesNotMatch(data.get("scheduledTasks"),/connectedTokens/);
  assert.equal(await book.claim(sample(),at()),null);
  await assert.rejects(createScheduleBook({localStorage:env.localStorage}).claim(sample(),at()),/互斥/);
  data.set("scheduledTasks","{");
  assert.throws(()=>book.read());
  assert.equal(await book.claim(sample(),at()),null);
  assert.equal(data.get("scheduledTasks"),"{");
});

test("同一分钟登记归属被替换时不允许继续，遗留完成状态不能覆盖另一页",async()=>{
  const {data,book}=harness();
  const ticket=await book.claim(sample(),at());
  const marker=JSON.parse(data.get(record));
  data.set(record,JSON.stringify({...marker,owner:"another-tab"}));
  assert.equal(ticket.current(),false);
  assert.equal(await ticket.update("completed"),false);
});

test("无 Web Locks 时模拟 IndexedDB 事务提交和跨页延迟，事务中的分钟标记阻止第二次登记",async()=>{
  const values=new Map();
  const db={
    close(){},transaction(store,mode) {
      assert.equal(mode,"readwrite");
      const tx={objectStore:()=>({
        get(key){
          const request={result:values.get(key)};
          queueMicrotask(()=>{request.onsuccess();if(!tx.aborted) tx.oncomplete();});
          return request;
        },put(value,key){values.set(key,value);}
      }),abort(){this.aborted=true;this.onabort();}};
      return tx;
    },
  };
  const indexedDB={open(){const req={result:db};queueMicrotask(()=>req.onsuccess());return req;}};
  const tab=()=>createScheduleBook({localStorage:harness().storage,indexedDB});
  assert.ok(await tab().claim(sample(),at()));
  assert.equal(await tab().claim(sample(),at()),null);
  assert.ok(await tab().claim(sample(),at(12,1)));
});

test("排队期间停用再启用仍取消旧项，修改其他计划不取消原计划",async()=>{
  const {book}=harness();
  const ticket=await book.claim(sample(),at());
  assert.equal(await book.save([sample(),{...sample(),id:"s2"}],book.read().raw),true);
  assert.equal(ticket.current(),true);
  const {raw,tasks}=book.read();
  tasks[0].enabled=false;
  assert.equal(await book.save(tasks,raw),true);
  const after=book.read();
  after.tasks[0].enabled=true;
  assert.equal(await book.save(after.tasks,after.raw),true);
  assert.equal(ticket.current(),false);
  assert.equal(await book.claim(book.read().tasks[0],at()),null);
});

test("页面实际每十秒轮询日计划和 Cron，保留同分钟原任务顺序",async()=>{
  const tasks=[sample(),{...sample(),id:"cron",runType:"cron"},{...sample(),id:"off",enabled:false}];
  let tick;
  const called=[];
  const input={
    Date:class extends Date{constructor(){super(2026,11,23,20,0,0);}},
    scheduledTasks:{value:tasks},localStorage:{getItem:()=>"same"},scheduleRevision:"same",
    intervalId:{value:null},setInterval:(fn,delay)=>{assert.equal(delay,10000);tick=fn;return 1;},
    matchesCronExpression:()=>true,claimScheduledTask:async t=>{called.push(t.id);},
    addLog:row=>{throw Error(row.message);},
  };
  new Function(...Object.keys(input),body("const startScheduler = () => {","  }, 10000); // Check every 10 seconds")+"  },10000);};startScheduler();")(...Object.values(input));
  await tick();
  assert.deepEqual(called,["s1","cron"]);
});
