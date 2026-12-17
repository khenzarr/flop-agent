import {readFile,writeFile,rename,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {assessOutput} from './tasks.mjs';
import {recoverPendingChannels} from './recovery.mjs';
const raw=/^(0|[1-9][0-9]*)$/;
export function continuousSettings(config){
 const c=config.continuous;if(!c?.enabled)return null;
 if(typeof c.directoryFile!=='string'||!c.directoryFile||!raw.test(c.reserveRaw??'')||!Number.isSafeInteger(c.checkSeconds)||c.checkSeconds<30)throw Error('CONTINUOUS_CONFIG_INVALID');
 for(const key of ['quoteBatchSize','pricingConcurrency'])if(c[key]!==undefined&&(!Number.isSafeInteger(c[key])||c[key]<1))throw Error('CONTINUOUS_CONFIG_INVALID');
 for(const key of ['purchaseMaxCostRaw','purchaseReserveRaw']){
  if(c[key]!==undefined&&!raw.test(c[key]))throw Error('CONTINUOUS_CONFIG_INVALID');
 }
 if(c.purchaseMaxCostRaw==='0')throw Error('CONTINUOUS_CONFIG_INVALID');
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
 return records.filter(r=>{
  if(r.paymentAddress!==address||!['UNKNOWN','VERIFIED_PAYMENT_PENDING','PAYMENT_REPORTED'].includes(r.status)||!r.journal?.some(x=>x.kind==='chain-submit'))return false;
  const o=r.observation;
  if(typeof o?.channelId==='string'&&o.channelId===r.privateIntent?.channelId&&o.originalSubmissionCannotLand===true)return false;
  // The original task and payment remain unresolved; a distinct new signed offer may be bought after its channel lifetime.
  if(typeof o?.channelId==='string'&&o.channelId===r.privateIntent?.channelId&&['Open','PendingAck'].includes(o.channelState)&&raw.test(o.finalizedBlock??'')&&raw.test(o.channelDeadlineBlock??'')&&BigInt(o.finalizedBlock)>BigInt(o.channelDeadlineBlock))return false;
  return true;
 }).map(r=>r.candidate.miner);
}
export function recentUnavailableMiners(records,address,now=Date.now()){
 const latest=new Map();for(const r of records){if(r.paymentAddress!==address||!r.candidate?.miner)continue;const old=latest.get(r.candidate.miner);if(!old||r.createdAt>old.createdAt)latest.set(r.candidate.miner,r);}
 return [...latest.values()].filter(r=>['FAILED_NO_SEND','RESELECT'].includes(r.status)||r.errorCode==='TRANSACTION_FINALIZED_FAILED').filter(r=>Number.isFinite(Date.parse(r.finishedAt))&&now-Date.parse(r.finishedAt)<120000).map(r=>r.candidate.miner);
}
export async function reconcilePending({store,adapter,address,emit=()=>{},now=Date.now,limit=Infinity,includeHistory=true,historyOnly=false,signal}={}){
 const clock=now();
 const rows=(await store.list()).filter(r=>r.paymentAddress===address&&r.privateIntent&&['UNKNOWN','VERIFIED_PAYMENT_PENDING','PAYMENT_REPORTED'].includes(r.status)&&r.settlementVerification!=='FINALIZED_EXACT'&&(historyOnly?clock-Date.parse(r.createdAt)>=3600000&&r.status!=='VERIFIED_PAYMENT_PENDING':(includeHistory||r.status==='VERIFIED_PAYMENT_PENDING'||clock-Date.parse(r.createdAt)<3600000))).filter(r=>!r.nextReconcileAt||Date.parse(r.nextReconcileAt)<=clock)
  .sort((a,b)=>Number(b.cleanupObservedState==='Closed')-Number(a.cleanupObservedState==='Closed')||String(a.lastReconciledAt??'').localeCompare(String(b.lastReconciledAt??''))||b.createdAt.localeCompare(a.createdAt)).slice(0,limit);
 for(const row of rows){
  if(signal?.aborted)break;
  try{
   const observation=await adapter.reconcile({intent:row.privateIntent,claim:row.privateClaim,submission:row.journal?.find(x=>x.kind==='chain-submit')});
   await store.update(row.id,r=>{
    r.lastReconciledAt=new Date(clock).toISOString();r.observation=observation;
    const prior=r.reconcileAttempts??0;r.reconcileAttempts=prior+1;
    const age=clock-Date.parse(r.createdAt);
    const delay=r.privateClaim&&age<3600000?30000:Math.min(21600000,300000*2**Math.min(prior,6));
    r.nextReconcileAt=new Date(clock+delay).toISOString();
    if(observation.originalSubmissionCannotLand===true&&observation.channelState==='MISSING'){
     r.status='UNFUNDED_EXPIRED';r.fundingOutcome='FINALIZED_ABSENT';delete r.nextReconcileAt;
    }
    if(observation.settlementVerification==='FINALIZED_EXACT'&&['SETTLED','REFUNDED'].includes(observation.kind)){
     if(r.recovery?.txHash===observation.txHash){r.recovery.state='FINALIZED';r.recovery.blockHash=observation.blockHash;delete r.recovery.errorCode;}
     delete r.nextReconcileAt;r.settledObservedAt=new Date(clock).toISOString();r.settlementVerification='FINALIZED_EXACT';r.status=observation.kind==='REFUNDED'?'REFUNDED':typeof r.output==='string'?'COMPLETE':'PAYMENT_REPORTED';
     if(typeof r.output==='string')r.assessment=assessOutput(r.task,r.output);
    }
   });
   if(observation.settlementVerification==='FINALIZED_EXACT')adapter.finishCloseDelivery?.(row.privateIntent.channelId);
   emit({event:'payment-reconciled',id:row.id,kind:observation.kind,finality:observation.settlementVerification});
  }catch(e){await store.update(row.id,r=>{r.lastReconciledAt=new Date(clock).toISOString();r.reconcileAttempts=(r.reconcileAttempts??0)+1;r.nextReconcileAt=new Date(clock+Math.min(21600000,60000*2**Math.min(r.reconcileAttempts,8))).toISOString();});emit({event:'payment-check-waiting',id:row.id,reason:/^[A-Z_]+$/.test(e?.code??'')?e.code:'PROVIDER_UNAVAILABLE'});}
 }
}
/** Both lanes run inside the one locked wallet process; faucet signs messages, not wallet extrinsics. */
export function startMaintenance({store,adapter,funding,fundingAdapter,wallet,signal,intervalSeconds,reserveRaw='0',recoveryEnabled=true,emit=()=>{}}){
 let stopped=false;const active=new Map();
 const launch=(name,work)=>{if(stopped||signal?.aborted||active.has(name))return;const p=Promise.resolve().then(work).catch(error=>emit({event:name+'-waiting',reason:/^[A-Z][A-Z0-9_]{2,79}$/.test(error?.code??'')?error.code:'PROVIDER_UNAVAILABLE'})).finally(()=>active.delete(name));active.set(name,p);};
 const pulse=()=>{
  launch('payment-monitor',()=>reconcilePending({store,adapter,address:wallet.address,emit,limit:4,includeHistory:false,signal}));
  launch('payment-history',()=>reconcilePending({store,adapter,address:wallet.address,emit,limit:4,historyOnly:true,signal}));
  if(recoveryEnabled&&typeof adapter.connection==='function')launch('channel-cleanup',()=>recoverPendingChannels({store,adapter,wallet,reserveRaw,signal,emit}));
  launch('faucet-monitor',async()=>{
   const result=await funding.ensureFunds({wallet,adapter:fundingAdapter,requiredRaw:'0',claimWhenEligible:true,signal});
   emit({event:'faucet-monitor',ready:result.ready,reason:result.reason,outcome:result.outcome,nextCheckAt:result.nextCheckAt});
  });
 };
 pulse();const timer=setInterval(pulse,Math.min(intervalSeconds,30)*1000);timer.unref();
 return {stop:async()=>{stopped=true;clearInterval(timer);await Promise.allSettled([...active.values()]);}};
}
