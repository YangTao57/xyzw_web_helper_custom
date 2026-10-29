import {normalizeMarketList,runJianghuMarket} from './jianghuMarket.js';
export function createTasksJianghuMarket(d) {
 let active=false,cancelled=false;
 const stopped=()=>cancelled||d.shouldStop.value;
 const log=(name,message,type='info')=>d.addLog({time:new Date().toLocaleTimeString(),type,message:`[江湖黑市][${name}] ${message}`});
 return {
  stopJianghuMarket(){cancelled=true;},
  async batchJianghuMarket(input){
   if(active||d.isBusy()||!d.selectedTokens.value.length)return;
   let list;try{list=normalizeMarketList(input);}catch(e){d.message.error(e.message);return;}
   active=true;cancelled=false;d.shouldStop.value=false;d.isRunning.value=true;d.rows.value=[];let lease;
   try{
    lease=await d.acquireLease();
    for(const id of [...new Set(d.selectedTokens.value)]){
     if(stopped())break;
     const name=d.tokens.value.find(t=>t.id===id)?.name||String(id);let connected=false,submitted=false,last=0;
     const open=async()=>{if(!connected){await d.openReadOnly(id,()=>!submitted&&stopped());connected=true;last=Date.now();}};
     d.tokenStatus.value[id]='running';
     try{
      await open();
      const result=await runJianghuMarket({id,list,ledger:d.ledger,stopped,onLog:m=>log(name,m),
       onUncertain:async()=>{await d.closeReadOnly(id);connected=false;},
       send:async(cmd,body)=>{
        await open();const wait=Math.max(0,1000-(Date.now()-last));if(wait)await new Promise(r=>setTimeout(r,wait));
        if(cmd==='activity_buystoregoods'&&stopped())throw Object.assign(new Error('用户主动停止'),{status:'stopped',notSent:true});
        last=Date.now();if(cmd==='activity_buystoregoods')submitted=true;
        return d.tokenStore.sendMessageWithPromise(id,cmd,body,10000);
       }});
      d.rows.value.push({id,name,...result});d.tokenStatus.value[id]=['completed','skipped','reconciled','closed','insufficient'].includes(result.status)?'completed':'failed';
      log(name,result.message,['completed','skipped'].includes(result.status)?'info':'warning');
     }catch{d.rows.value.push({id,name,status:'unverified',message:'连接或执行异常，请核对；未自动重试'});d.tokenStatus.value[id]='failed';log(name,'连接或执行异常，请核对；未自动重试','warning');}
     finally{try{await d.closeReadOnly(id);}catch{log(name,'关闭连接失败','warning');}}
    }
   }finally{try{await d.releaseLease(lease);}finally{active=false;d.isRunning.value=false;}}
  }
 };
}
