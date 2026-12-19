import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { reactive, ref } from "vue";
import * as bin from "../src/utils/binTokenImport.js";

// 只用人工字节和内存存储，运行单角色表单的真实队列和提交逻辑。
const vue = readFileSync(new URL("../src/views/TokenImport/singlebin.vue",import.meta.url),"utf8");
const script=vue.match(/<script lang="ts" setup>([\s\S]*?)<\/script>/)[1].replace(/^import .*;$/gm,"");
const js=ts.transpileModule(script,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
const file=(id,name=`角色${id}.bin`)=>new File([new Uint8Array([id])],name);
function fixture({ existing=[], auth, storage }={}) {
  const accounts=reactive(existing), calls=[], notices=[], events=[];
  let cleanup;
  const deps={
    ...bin, reactive,ref, onBeforeUnmount:f=>{cleanup=f;}, defineEmits:()=>name=>events.push(name),
    useMessage:()=>Object.fromEntries(["success","error","warning"].map(k=>[k,t=>notices.push(t)])),
    getTokenId:data=>String(new Uint8Array(data)[0]),
    transformToken:async bytes=>{
      const id=new Uint8Array(bytes)[0];
      calls.push("auth"+id);
      new Uint8Array(bytes)[0]=99;
      if(auth) await auth(id);
      return "secret"+id;
    },
    useIndexedDB:()=>({storeArrayBuffer:async(id,bytes)=>{
      calls.push("save"+new Uint8Array(bytes)[0]);return storage?storage(id):true;
    }}),
    useTokenStore:()=>({
      gameTokens:accounts,
      updateToken(id,fields){calls.push("update"+id);Object.assign(accounts.find(t=>t.id===id),fields);return true;},
      addToken(fields){calls.push("add"+fields.id);accounts.push(fields);return fields;},
    }),
  };
  const app=new Function(...Object.keys(deps),js+
    ";return {uploadBin,handleImport,roleList,cancel,stopping,importForm,profile,wait:()=>queue};")(...Object.values(deps));
  return { ...app, accounts,calls,notices,events,cleanup,async select(...files){
    for(const f of files) assert.equal(app.uploadBin(f),false);
    await app.wait();
  }};
}

test("单角色文件预览按内容去重，拒绝空文件及错误扩展名，取消不认证不保存", async()=>{
  const h=fixture();
  await h.select(file(1,"bin-12345服-2-111222333-小号.bin"),file(1,"重命名.DMP"),
    file(2,"小号.DMP"),new File([],"空.bin"),file(3,"文本.txt"));
  assert.equal(h.roleList.value.length,2);
  assert.deepEqual(h.profile(h.roleList.value[0]),{name:"小号",server:"123452",wsUrl:""});
  assert.equal(h.profile(h.roleList.value[1]).name,"小号");
  assert.equal(h.notices.length,3);
  h.cancel();
  assert.deepEqual(h.events,["cancel"]);
  assert.deepEqual(h.calls,[]);
  assert.equal(h.accounts.length,0);
});

test("文件按序确认，保留原始二进制及账号资料，不在列表或错误提示中展示凭据",async()=>{
  const old={id:"1",name:"自定义",server:"原服",wsUrl:"原地址",remark:"我的备注",group:"A",token:"old"};
  const h=fixture({existing:[{...old}]});
  await h.select(file(1),file(2));
  assert.deepEqual(h.calls,[]);
  await Promise.all([h.handleImport(),h.handleImport()]);
  assert.deepEqual(h.calls,["auth1","save1","update1","auth2","save2","add2"]);
  assert.deepEqual({...h.accounts[0]},{...old,token:"secret1",importMethod:"bin"});
  assert.equal(h.accounts[1].name,"角色2");
  assert.equal("data" in h.accounts[1],false);
  assert.deepEqual(h.events,["ok"]);
  assert.doesNotMatch(vue,/console\.|(?:row|role)\.token/);
  assert.doesNotMatch(h.notices.join(""),/secret/);
});

test("认证失败不落盘，保存失败不改账号，重试仅处理未成功条目，支持提交前手动改名",async()=>{
  let fail=true;
  const h=fixture({existing:[{id:"2",name:"原名",token:"原凭据"}],
    auth:id=>{if(id===1 && fail)throw Error("secret");}, storage:id=>id!=="2"||!fail});
  await h.select(file(1),file(2),file(3));
  await h.handleImport();
  assert.deepEqual(h.calls,["auth1","auth2","save2","auth3","save3","add3"]);
  assert.deepEqual({...h.accounts[0]},{id:"2",name:"原名",token:"原凭据"});
  assert.deepEqual(h.roleList.value.map(r=>r.id),["1","2"]);
  assert.doesNotMatch(JSON.stringify(h.roleList.value)+h.notices.join(""),/secret/);
  assert.deepEqual(h.events,[]);
  h.importForm.name="新名称";
  fail=false;
  await h.handleImport();
  assert.equal(h.accounts[0].name,"新名称");
  assert.equal(h.accounts[0].token,"secret2");
  assert.equal(h.calls.filter(c=>c==="add3").length,1);
  assert.deepEqual(h.events,["ok"]);
});

test("用户停止后只完成当前文件，后续可继续，关闭窗口丢弃迟到认证结果",async()=>{
  for (const close of [true,false]) {
    let resume;
    const pending=new Promise(resolve=>{resume=resolve;});
    const h=fixture({auth:()=>pending});
    await h.select(file(1),file(2));
    const task=h.handleImport();
    if(close) h.cleanup();
    else h.stopping.value=true;
    resume();
    await task;
    assert.deepEqual(h.calls,close?["auth1"]:["auth1","save1","add1"]);
    if(!close) {
      assert.equal(h.roleList.value.length,1);
      await h.handleImport();
      assert.equal(h.accounts.length,2);
    }
  }
});
test("关闭窗口后本地读取结果也不会重新进入待确认列表",async()=>{
  const h=fixture();
  const selecting=h.select(file(1),file(2));
  h.cleanup();
  await selecting;
  assert.equal(h.roleList.value.length,0);
  assert.deepEqual(h.calls,[]);
});
