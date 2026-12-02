import {randomUUID} from 'node:crypto';
import {access,readFile,unlink} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Store,quarantineInterrupted} from './store.mjs';
import {randomTask,assessOutput} from './tasks.mjs';
import {discover} from './discovery.mjs';
import {WalletSdkAdapter} from './protocol/wallet-sdk.mjs';
import {createHeadlessSigner} from './session.mjs';
import {AutoFaucet} from './faucet.mjs';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export const formatFlop=raw=>{const n=BigInt(raw),fraction=(n%10n**18n).toString().padStart(18,'0').replace(/0+$/,'');return (n/10n**18n).toString()+(fraction?'.'+fraction:'');};
export function validateConfig(c){
 if(c.network!=='testnet'||c.rpc!=='wss://testnet.flop.network/'||c.totalBudgetFlop!==null||c.minimumMultiplierPercent!==110)throw Error('CONFIG_POLICY_INVALID');
 if(!Array.isArray(c.modelPreference)||!c.modelPreference.length||!Number.isSafeInteger(c.channelDurationSeconds)||c.channelDurationSeconds<=0)throw Error('CONFIG_INVALID');
 for(const key of ['intervalSeconds','retrySeconds','discoveryCandidatesPerRound'])if(!Number.isSafeInteger(c[key])||c[key]<1)throw Error('CONFIG_INVALID');
 for(const key of ['officialOffers','endpointDirectory']){const u=new URL(c[key]);if(u.protocol!=='https:'||u.username||u.password)throw Error('CONFIG_URL_INVALID');}
 if(c.faucet!==undefined&&(typeof c.faucet!=='object'||c.faucet===null||typeof c.faucet.enabled!=='boolean'))throw Error('FAUCET_CONFIG_INVALID');
 return c;
}
export async function executeRecorded({store,candidate,task,session}){
 const id=randomUUID();await store.write({id,createdAt:new Date().toISOString(),status:'PREPARING',candidate,task,journal:[],rewardEligibility:'UNVERIFIED'});
 const hooks={
  saveIntent:async intent=>store.update(id,r=>{r.privateIntent=intent;}),
  beforeWrite:async(kind,data={})=>store.update(id,r=>{r.journal.push({kind,at:new Date().toISOString(),...data});r.status=kind==='wallet-sign'?'SIGNING':'RUNNING';}),
  saveVerified:async(receipt,claim,reply)=>store.update(id,r=>{r.privateReceipt=receipt;r.privateClaim=claim;if(reply!==undefined)r.output=reply;r.status='VERIFIED_PAYMENT_PENDING';}),
 };
 try{
  const result=await session(hooks);
  await store.update(id,r=>{r.output=result.reply??r.output;r.assessment=assessOutput(task,r.output);r.observation=result.observation;r.settlementVerification=result.settlementVerification;r.status=result.settlementVerification==='FINALIZED_EXACT'?'COMPLETE':'UNKNOWN';r.finishedAt=new Date().toISOString();});
 }catch(error){
  await store.update(id,r=>{r.status=r.journal.some(j=>['chain-submit','miner-post'].includes(j.kind))?'UNKNOWN':'FAILED_NO_SEND';const code=error?.code??error?.message;r.errorCode=typeof code==='string'&&/^[A-Z][A-Z0-9_]{2,79}$/.test(code)?code:'SESSION_UNCONFIRMED';if(r.status==='FAILED_NO_SEND'&&['MINIMUM_CHANGED_RESELECT','IDENTITY_CHANGED_RESELECT','OFFER_EXPIRED_RESELECT'].includes(code))r.status='RESELECT';
  if(r.status==='FAILED_NO_SEND'&&code==='WALLET_BALANCE_INSUFFICIENT'&&/^[1-9][0-9]*$/.test(error?.requiredRaw??'')){
   r.status='WAITING_FUNDS';r.requiredRaw=error.requiredRaw;
  }
  r.finishedAt=new Date().toISOString();});
 }
 return store.read(id);
}
export async function runAgent({root,config,wallet,dryRun=false,once=false,emit=()=>{},adapter=new WalletSdkAdapter(),discoverMiner=discover,createTask=randomTask,faucet}){
 validateConfig(config);const store=new Store(root);
 const funding=faucet??new AutoFaucet({root,config:config.faucet,emit});
 const release=await store.acquire();
 const fundingAbort=new AbortController();
 let fundingPauseUntil=0;
 let stopping=false,abortRequested=false,cancelActive=null,watcher;const stop=()=>{stopping=true;if(!cancelActive)fundingAbort.abort();emit({event:'stopping-after-current-session'});};
 process.on('SIGINT',stop);process.on('SIGTERM',stop);
 const stopPath=resolve(root,'.local','stop'),stopNowPath=resolve(root,'.local','stop-now');
 try{
  await quarantineInterrupted(store);
  for(const path of [stopPath,stopNowPath])try{await unlink(path);}catch(e){if(e.code!=='ENOENT')throw e;}
  watcher=setInterval(()=>{
   access(stopPath).then(()=>{stopping=true;if(!cancelActive)fundingAbort.abort();}).catch(()=>{});
   access(stopNowPath).then(async()=>{stopping=true;abortRequested=true;fundingAbort.abort();await cancelActive?.();}).catch(()=>{});
  },1000);watcher.unref();
  const wait=async ms=>{const until=Date.now()+Math.max(0,ms);while(!stopping&&Date.now()<until)await sleep(Math.min(500,until-Date.now()));};
  for(;;){
   if(stopping)break;
   if(fundingPauseUntil>Date.now()){await wait(fundingPauseUntil-Date.now());if(stopping)break;}
   try{await access(stopPath);break;}catch{}
   try{
    const candidate=await discoverMiner({adapter,config,root,address:wallet.address,emit});
    if(stopping)break;
    const task=config.tasks?.queueFile?await queuedTask(root,config.tasks.queueFile,store):createTask();
    if(!task){emit({event:'queue-complete'});break;}
    emit({event:'candidate-selected',miner:candidate.miner,endpoint:candidate.endpoint,model:candidate.model,escrowFlop:formatFlop(candidate.escrowRaw),task:task.kind,mode:dryRun?'dry-run':'live',...(candidate.selection?{selection:candidate.selection}:{})});
    if(dryRun){emit({event:'dry-run-complete',writes:0});if(once)break;}
    else{
     const result=await executeRecorded({store,candidate,task,session:async hooks=>{
      const lease=await adapter.connection();let prepared;
      const cancel=async()=>{abortRequested=true;await prepared?.dispose();};cancelActive=cancel;
      try{
       const signPayload=createHeadlessSigner(lease.api,wallet);
       prepared=await adapter.prepare({address:wallet.address,miner:candidate.miner,endpoint:candidate.endpoint,model:candidate.model,prompt:task.prompt,maxDurationSeconds:config.channelDurationSeconds,maxCostRaw:candidate.escrowRaw,maxFeeRaw:'0'}, {...hooks,signPayload});
       if(abortRequested||stopping)throw Error('WALLET_EXECUTION_STOPPED');
       for(const field of ['modelHash','measuredRoot','decodePolicyHash'])if(prepared.plan[field]?.toLowerCase()!==candidate[field]?.toLowerCase())throw Error('IDENTITY_CHANGED_RESELECT');
       if(prepared.plan.precision!==candidate.precision||prepared.plan.miner!==candidate.miner||prepared.plan.endpoint!==candidate.endpoint)throw Error('IDENTITY_CHANGED_RESELECT');
       const minimum=BigInt(prepared.plan.minimumEscrowRaw)>BigInt(candidate.offerMinimumRaw)?BigInt(prepared.plan.minimumEscrowRaw):BigInt(candidate.offerMinimumRaw);
       if((minimum*110n+99n)/100n!==BigInt(candidate.escrowRaw))throw Error('MINIMUM_CHANGED_RESELECT');
       const head=await lease.api.rpc.chain.getFinalizedHead(),header=await lease.api.rpc.chain.getHeader(head);
       if(BigInt(header.number.toString())>=BigInt(candidate.offerExpiry))throw Error('OFFER_EXPIRED_RESELECT');
       return await prepared.execute();
      }finally{if(cancelActive===cancel)cancelActive=null;try{await prepared?.dispose();}finally{await lease.api.disconnect();}}
     }});
     emit({event:'job-finished',id:result.id,status:result.status,outputCorrect:result.assessment?.correct??null,finality:result.settlementVerification??'UNVERIFIED'});
     if(result.status==='WAITING_FUNDS'){
      if(stopping)break;
      const supplied=await funding.ensureFunds({wallet,requiredRaw:result.requiredRaw,adapter,signal:fundingAbort.signal});
      if(supplied.ready){
       await store.update(result.id,r=>{r.status='RESELECT_AFTER_FUNDING';});
       emit({event:'funds-ready-reselecting',id:result.id});
       continue; // Fresh terms, minimum, identity and unsigned nonce after funding.
      }
      const next=Date.parse(supplied.nextCheckAt??'');
      fundingPauseUntil=Number.isFinite(next)&&next>Date.now()?next:Date.now()+Math.max(config.retrySeconds,config.faucet?.minCheckIntervalSeconds??300)*1000;
      emit({event:'waiting-for-funds',reason:supplied.reason,nextCheckAt:new Date(fundingPauseUntil).toISOString()});
      if(once)break;
      continue;
     }
    }
    if(once||stopping)break;
    await wait(config.intervalSeconds*1000);
   }catch(error){const code=error?.code??error?.message;emit({event:'waiting',reason:typeof code==='string'&&/^[A-Z_]+$/.test(code)?code:'PROVIDER_UNAVAILABLE'});if(once)throw Error('ROUND_NOT_READY');await wait(config.retrySeconds*1000);}
  }
 }finally{clearInterval(watcher);process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);try{await adapter.closeConnection();}finally{await release();}}
}
async function queuedTask(root,file,store){
 const tasks=JSON.parse(await readFile(resolve(root,file),'utf8'));if(!Array.isArray(tasks))throw Error('TASK_QUEUE_INVALID');
 const used=new Set((await store.list()).filter(r=>!['WAITING_FUNDS','RESELECT_AFTER_FUNDING','RESELECT'].includes(r.status)).map(r=>r.task.id));
 for(const t of tasks){if(typeof t.id!=='string'||typeof t.prompt!=='string'||!t.prompt.trim())throw Error('TASK_QUEUE_INVALID');if(!used.has(t.id))return {...t,kind:'user-task'};}
 return null;
}
