import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computed, reactive, ref, watch } from "vue";
import { parse, compileScript, compileTemplate } from "vue/compiler-sfc";
import { HERO_DICT } from "../src/utils/HeroList.js";
import { verifyDist } from "../scripts/maintenance/verifyDist.mjs";

const read = path => readFileSync(new URL("../src/"+path,import.meta.url),"utf8");
const hero = read("components/cards/HeroUpgradeCard.vue");
const tower = read("components/Tower/WeirdTowerStatus.vue");
const batch = read("views/BatchDailyTasks.vue");
const between = (code,start,end) => code.slice(code.indexOf(start),code.indexOf(end,code.indexOf(start)));

test("批量页、武将和怪异塔的脚本和模板都可编译，长任务名与倒计时分离",()=>{
  for (const [name,code] of [["batch",batch],["hero",hero],["tower",tower]]) {
    const {descriptor,errors}=parse(code,{filename:name+".vue"});
    assert.deepEqual(errors,[]);
    compileScript(descriptor,{id:name});
    const tpl=compileTemplate({source:descriptor.template.content,filename:name+".vue",id:name});
    assert.deepEqual(tpl.errors,[]);
  }
  assert.match(batch,/class="schedule-name" :title="shortestCountdownTask.task.name"/);
  assert.match(batch,/class="schedule-time"/);
  assert.match(batch,/text-overflow: ellipsis/);
});

test("角色信息未到、未知武将、切号与满级不触发升级，已知武将资料实时更新",async()=>{
  const calls=[];
  const store=reactive({selectedToken:{id:"a",roleId:5}, gameData:{},getWebSocketStatus:()=>"connected",
    sendMessageWithPromise:async (...args)=>{calls.push(args);return {};},sendGetRoleInfo:async()=>{}});
  const api=new Function("tokenStore","HERO_DICT","ref","watch","computed","message",
    between(hero,"const HeroValue =","</script>")+";return {HeroOptions,HeroItem,HeroValue,orderHeroUpgrade,levelHeroUpgrade}")(
    store,HERO_DICT,ref,watch,computed,{warning(){},error(){}});
  assert.deepEqual(api.HeroOptions.value,[]);
  store.gameData.roleInfo={role:{roleId:5,heroes:{none:null,unknown:{heroId:999999,level:10},known:{heroId:107,level:3}}}};
  assert.match(api.HeroOptions.value[0].label,/未知武将 999999/);
  assert.equal(api.HeroOptions.value[0].disabled,true);
  api.HeroValue.value=999999;
  await api.orderHeroUpgrade();await api.levelHeroUpgrade();
  assert.equal(calls.length,0);
  api.HeroValue.value=107;
  assert.equal(api.HeroItem.value.name,"吕布");
  store.gameData.roleInfo.role.heroes.known.level=6000;
  assert.equal(api.HeroItem.value,null);
  await api.levelHeroUpgrade();
  assert.equal(calls.length,0);
  store.selectedToken={id:"b",roleId:6};
  assert.equal(api.HeroValue.value,null);assert.deepEqual(api.HeroOptions.value,[]);
});

test("怪异塔手动刷新去重，爬塔、合成、使用道具时不刷新，失败提示，切号不误报",async()=>{
  let resolve,requests=0;
  const notices=[];
  const deps={tokenStore:{selectedToken:{id:"a"},getWebSocketStatus:()=>"connected",
      sendMessageWithPromise:async(id,cmd)=>{assert.equal(cmd,"evotower_getinfo");requests++;return new Promise(r=>{resolve=r;});}},
    isRefreshing:ref(false),isClimbing:ref(false),isUsingItems:ref(false),isMerging:ref(false),
    message:{success:()=>notices.push("ok"),warning:()=>notices.push("error")}};
  const refresh=new Function(...Object.keys(deps),between(tower,"const getTowerInfo =","/**\n * 补领")+";return refreshTower;")(...Object.values(deps));
  for(const busy of [deps.isClimbing,deps.isUsingItems,deps.isMerging]){busy.value=true;await refresh();busy.value=false;}
  assert.equal(requests,0);
  const a=refresh();await refresh();assert.equal(requests,1);
  resolve({evoTower:{energy:0}});await a;
  const b=refresh();resolve({});await b;
  const c=refresh();deps.tokenStore.selectedToken.id="b";resolve({evoTower:{}});await c;
  assert.deepEqual(notices,["ok","error"]);assert.equal(deps.isRefreshing.value,false);
});

test("部署检查按 HTML 实际引用查找，丢失、空资源、越界及 Worker 缺失或不一致均失败",()=>{
  const root=mkdtempSync(join(tmpdir(),"xyzw-dist-"));
  const put=(name,text)=>writeFileSync(join(root,name),text);
  const html='<div id="app"></div><script src="/assets/abc.js?v=3"></script><link href="./assets/main.css#x" rel="stylesheet"><script src="https://example.org/ext"></script>';
  try{
    mkdirSync(join(root,"dist/assets"),{recursive:true});
    put("dist/index.html",html);put("worker.js","x");put("dist/_worker.js","x");
    assert.throws(()=>verifyDist(root),/abc.js/);
    put("dist/assets/abc.js","export{}");put("dist/assets/main.css","");
    assert.throws(()=>verifyDist(root),/main.css/);
    put("dist/assets/main.css","body{}");
    assert.equal(verifyDist(root),2);
    put("dist/index.html",html.replace("/assets/abc.js","../worker.js"));
    assert.throws(()=>verifyDist(root),/非法/);
    put("dist/index.html",html.replace('id="app"','id="wrong"'));
    assert.throws(()=>verifyDist(root),/#app/);
    put("dist/index.html",html);put("dist/_worker.js","y");
    assert.throws(()=>verifyDist(root),/不一致/);
    rmSync(join(root,"worker.js"));assert.throws(()=>verifyDist(root),/worker.js/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
