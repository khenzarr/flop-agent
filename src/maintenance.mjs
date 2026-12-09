import {readFile,writeFile,rename,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {assessOutput} from './tasks.mjs';
const raw=/^(0|[1-9][0-9]*)$/;
export function continuousSettings(config){
 const c=config.continuous;if(!c?.enabled)return null;
 if(typeof c.directoryFile!=='string'||!c.directoryFile||!raw.test(c.reserveRaw??'')||!Number.isSafeInteger(c.checkSeconds)||c.checkSeconds<30)throw Error('CONTINUOUS_CONFIG_INVALID');
 if(c.directoryRefreshUrl!==undefined&&c.directoryRefreshUrl!=='https://flop.trackingport.com/api/miners')throw Error('CONTINUOUS_DIRECTORY_INVALID');
 return c;
}
export async function readPacing(root){
 try{const s=JSON.parse(await readFile(resolve(root,'.local','continuous-state.json'),'utf8'));if(s.version!==1||!Number.isFinite(Date.parse(s.nextPurchaseAt)))throw Error('CONTINUOUS_STATE_INVALID');return s;}
 catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export function pacingDelayMs(costRaw,policy={refillRaw:'10000000000000000000',cooldownSeconds:86400}){
 const cost=BigInt(costRaw),refill=BigInt(policy.refillRaw),period=BigInt(policy.cooldownSeconds)*1000n;
 if(cost<0n||refill<=0n||period<=0n)throw Error('PACING_POLICY_INVALID');
 const value=(cost*period+refill-1n)/refill;if(value>BigInt(Number.MAX_SAFE_INTEGER))throw Error('PACING_POLICY_INVALID');return Number(value);
}
export async function savePacing({root,row,policy,now=Date.now()}){
 if(!row.journal?.some(x=>x.kind==='chain-submit'))return null;
 const cost=(BigInt(row.candidate.escrowRaw)+BigInt(row.openingFeeEstimateRaw??'0')).toString();
 const state={version:1,lastJobId:row.id,lastMaximumCostRaw:cost,nextPurchaseAt:new Date(now+pacingDelayMs(cost,policy)).toISOString()};
 const dir=resolve(root,'.local');await mkdir(dir,{recursive:true});const path=resolve(dir,'continuous-state.json'),tmp=path+'.'+randomUUID()+'.tmp';
 await writeFile(tmp,JSON.stringify(state),{mode:0o600});await rename(tmp,path);return state;
}
export function pendingMiners(records,address){
 return records.filter(r=>r.paymentAddress===address&&['UNKNOWN','VERIFIED_PAYMENT_PENDING','PAYMENT_REPORTED'].includes(r.status)&&r.journal?.some(x=>x.kind==='chain-submit')).map(r=>r.candidate.miner);
}
export async function reconcilePending({store,adapter,address,emit=()=>{}}){
 const rows=(await store.list()).filter(r=>r.paymentAddress===address&&r.privateIntent&&['UNKNOWN','VERIFIED_PAYMENT_PENDING','PAYMENT_REPORTED'].includes(r.status));
 for(const row of rows){
  try{
   const observation=await adapter.reconcile({intent:row.privateIntent,claim:row.privateClaim});
   await store.update(row.id,r=>{
    r.lastReconciledAt=new Date().toISOString();r.observation=observation;
    if(observation.settlementVerification==='FINALIZED_EXACT'&&['SETTLED','REFUNDED'].includes(observation.kind)){
     r.settlementVerification='FINALIZED_EXACT';r.status=observation.kind==='REFUNDED'?'REFUNDED':typeof r.output==='string'?'COMPLETE':'PAYMENT_REPORTED';
     if(typeof r.output==='string')r.assessment=assessOutput(r.task,r.output);
    }
   });
   emit({event:'payment-reconciled',id:row.id,kind:observation.kind,finality:observation.settlementVerification});
  }catch(e){emit({event:'payment-check-waiting',id:row.id,reason:/^[A-Z_]+$/.test(e?.code??'')?e.code:'PROVIDER_UNAVAILABLE'});}
 }
}
/** Both lanes run inside the one locked wallet process; faucet signs messages, not wallet extrinsics. */
export function startMaintenance({store,adapter,funding,fundingAdapter,wallet,signal,intervalSeconds,emit=()=>{}}){
 let stopped=false;const active=new Map();
 const launch=(name,work)=>{if(stopped||signal?.aborted||active.has(name))return;const p=Promise.resolve().then(work).catch(()=>emit({event:name+'-waiting',reason:'PROVIDER_UNAVAILABLE'})).finally(()=>active.delete(name));active.set(name,p);};
 const pulse=()=>{
  launch('payment-monitor',()=>reconcilePending({store,adapter,address:wallet.address,emit}));
  launch('faucet-monitor',async()=>{
   const result=await funding.ensureFunds({wallet,adapter:fundingAdapter,requiredRaw:'0',claimWhenEligible:true,signal});
   emit({event:'faucet-monitor',ready:result.ready,reason:result.reason,outcome:result.outcome,nextCheckAt:result.nextCheckAt});
  });
 };
 pulse();const timer=setInterval(pulse,intervalSeconds*1000);timer.unref();
 return {stop:async()=>{stopped=true;clearInterval(timer);await Promise.allSettled([...active.values()]);}};
}
