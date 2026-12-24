import {randomUUID} from 'node:crypto';
import {access,readFile,unlink} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Store,quarantineInterrupted} from './store.mjs';
import {randomTask,assessOutput} from './tasks.mjs';
import {benchmarkCalibration, benchmarkFits, QWEN_32B} from './benchmark.mjs';
import {classifyWalletFailure} from './protocol/errors.mjs';
import {discover} from './discovery.mjs';
import {WalletSdkAdapter} from './protocol/wallet-sdk.mjs';
import {createHeadlessSigner} from './session.mjs';
import {AutoFaucet} from './faucet.mjs';
import {bootstrapPhase,bootstrapDiscoveryConfig} from './bootstrap.mjs';
import {continuousSettings,pendingMiners,recentUnavailableMiners,startMaintenance} from './maintenance.mjs';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export const formatFlop=raw=>{const n=BigInt(raw),fraction=(n%10n**18n).toString().padStart(18,'0').replace(/0+$/,'');return (n/10n**18n).toString()+(fraction?'.'+fraction:'');};
export function validateConfig(c){
 if(c.network!=='testnet'||c.rpc!=='wss://testnet.flop.network/'||c.totalBudgetFlop!==null||c.minimumMultiplierPercent!==110)throw Error('CONFIG_POLICY_INVALID');
 if(!Array.isArray(c.modelPreference)||!c.modelPreference.length||!Number.isSafeInteger(c.channelDurationSeconds)||c.channelDurationSeconds<=0)throw Error('CONFIG_INVALID');
 for(const key of ['intervalSeconds','retrySeconds','discoveryCandidatesPerRound'])if(!Number.isSafeInteger(c[key])||c[key]<1)throw Error('CONFIG_INVALID');
 for(const key of ['officialOffers','endpointDirectory']){const u=new URL(c[key]);if(u.protocol!=='https:'||u.username||u.password)throw Error('CONFIG_URL_INVALID');}
 if(c.faucet!==undefined&&(typeof c.faucet!=='object'||c.faucet===null||typeof c.faucet.enabled!=='boolean'))throw Error('FAUCET_CONFIG_INVALID');
 if(c.bootstrap?.enabled){
  const b=c.bootstrap;
  for(const key of ['preferredBalanceRaw','minimumEscrowRaw','maximumMinimumRaw'])if(typeof b[key]!=='string'||!/^([1-9][0-9]*)$/.test(b[key]))throw Error('BOOTSTRAP_CONFIG_INVALID');
  for(const key of ['channelDurationSeconds','discoveryCandidatesPerRound'])if(b[key]!==undefined&&(!Number.isSafeInteger(b[key])||b[key]<1))throw Error('BOOTSTRAP_CONFIG_INVALID');
  if(typeof b.directoryFile!=='string'||!b.directoryFile||!Array.isArray(b.modelPreference)||!b.modelPreference.length||BigInt(b.minimumEscrowRaw)>BigInt(b.maximumMinimumRaw))throw Error('BOOTSTRAP_CONFIG_INVALID');
 }
 continuousSettings(c);
 return c;
}
export async function executeRecorded({store,candidate,task,session,paymentAddress}){
 const id=randomUUID();await store.write({id,createdAt:new Date().toISOString(),status:'PREPARING',candidate,task,...(paymentAddress?{paymentAddress}:{}),journal:[],rewardEligibility:'UNVERIFIED'});
 const hooks={id,
  saveIntent:async intent=>store.update(id,r=>{r.privateIntent=intent;}),
  beforeWrite:async(kind,data={})=>store.update(id,r=>{r.journal.push({kind,at:new Date().toISOString(),...data});r.status=kind==='wallet-sign'?'SIGNING':r.privateReceipt?'VERIFIED_PAYMENT_PENDING':'RUNNING';}),
  saveSubmission:async submission=>store.update(id,r=>{r.rpcSubmission={...submission,at:new Date().toISOString()};}),
  saveCloseDelivery:async delivery=>store.update(id,r=>{r.closeDelivery=delivery;}),
  saveVerified:async(receipt,claim,reply)=>store.update(id,r=>{r.privateReceipt=receipt;r.privateClaim=claim;if(reply!==undefined)r.output=reply;r.status='VERIFIED_PAYMENT_PENDING';}),
 };
 try{
  const result=await session(hooks);
  await store.update(id,r=>{r.output=result.reply??r.output;r.assessment=assessOutput(task,r.output);r.observation=result.observation;r.settlementVerification=result.settlementVerification;r.status=result.settlementVerification==='FINALIZED_EXACT'?'COMPLETE':result.settlementVerification==='PENDING'?'VERIFIED_PAYMENT_PENDING':'UNKNOWN';r.finishedAt=new Date().toISOString();});
 }catch(error){
  await store.update(id,r=>{r.status=r.journal.some(j=>['chain-submit','miner-post'].includes(j.kind))?'UNKNOWN':'FAILED_NO_SEND';const code=error?.code??error?.message;const classified=classifyWalletFailure(error);r.errorCode=typeof code==='string'&&/^[A-Z][A-Z0-9_]{2,79}$/.test(code)?code:classified.code==='WALLET_EXECUTION_REFUSED'?'SESSION_UNCONFIRMED':classified.code;if(r.status==='FAILED_NO_SEND'&&['MINIMUM_CHANGED_RESELECT','IDENTITY_CHANGED_RESELECT','OFFER_EXPIRED_RESELECT','OFFER_NONCE_USED_RESELECT','WALLET_OFFER_UNAVAILABLE_RESELECT','MINER_CAPACITY_FULL_RESELECT','MINER_CAPACITY_UNAVAILABLE_RESELECT'].includes(classified.code.endsWith('_RESELECT')?classified.code:code))r.status='RESELECT';
  if(r.status==='FAILED_NO_SEND'&&code==='WALLET_BALANCE_INSUFFICIENT'&&/^[1-9][0-9]*$/.test(error?.requiredRaw??'')){
   r.status='WAITING_FUNDS';r.requiredRaw=error.requiredRaw;if(/^(0|[1-9][0-9]*)$/.test(error.spendableRaw??''))r.spendableRaw=error.spendableRaw;
  }
  if(classified.code==='RPC_TRANSACTION_REJECTED'&&!r.journal.some(j=>j.kind==='miner-post')){
   r.status='RESELECT';r.fundingOutcome='RPC_REJECTED_BEFORE_INCLUSION';
   r.rpcRejection={reason:classified.rpcReason,code:classified.rpcErrorCode};
  }
  if(classified.minerPhase){r.minerPhase=classified.minerPhase;r.minerHttpStatus=classified.minerHttpStatus;}
  if(classified.code==='TRANSACTION_FINALIZED_FAILED'&&r.journal.some(j=>j.kind==='chain-submit')&&!r.journal.some(j=>j.kind==='miner-post')){r.status='FAILED_ON_CHAIN';r.fundingOutcome='FINALIZED_REJECTED';}
  const diagnostic=error?.diagnostics?.failure;
  if(diagnostic&&/^[a-z_]{1,40}$/i.test(diagnostic.stage??'')&&/^[a-z0-9_]{1,80}$/i.test(diagnostic.code??''))r.sessionFailure={stage:diagnostic.stage,code:diagnostic.code};
  if(r.output!==undefined&&r.privateClaim&&r.privateReceipt&&r.journal.some(j=>j.kind==='chain-submit'))r.status='VERIFIED_PAYMENT_PENDING';
  r.finishedAt=new Date().toISOString();});
 }
 return store.read(id);
}
export async function runAgent({root,config,wallet,dryRun=false,once=false,emit=()=>{},adapter=new WalletSdkAdapter(),discoverMiner=discover,createTask=randomTask,faucet,fundingAdapter=adapter}){
 validateConfig(config);const store=new Store(root),continuous=continuousSettings(config);
 const funding=faucet??new AutoFaucet({root,config:config.faucet,emit});
 const release=await store.acquire();
 const fundingAbort=new AbortController();
 let fundingPauseUntil=0,pendingFundingRaw=null,pendingFundingId=null;
 let bootstrapCheck=!dryRun&&config.faucet?.enabled===true&&typeof fundingAdapter.account==='function';
 let maintenance,pendingBenchmark;
 let stopping=false,abortRequested=false,cancelActive=null,watcher;const stop=()=>{stopping=true;if(!cancelActive)fundingAbort.abort();emit({event:'stopping-after-current-session'});};
 process.on('SIGINT',stop);process.on('SIGTERM',stop);
 const stopPath=resolve(root,'.local','stop'),stopNowPath=resolve(root,'.local','stop-now');
 try{
  await quarantineInterrupted(store);
  if(!dryRun&&continuous)maintenance=startMaintenance({store,adapter,funding,fundingAdapter,wallet,signal:fundingAbort.signal,intervalSeconds:continuous.checkSeconds,reserveRaw:continuous.reserveRaw,recoveryEnabled:continuous.recoveryEnabled!==false,emit});
  if(!dryRun){
   const prior=(await store.list()).filter(r=>r.status==='WAITING_FUNDS'&&r.paymentAddress===wallet.address&&/^[1-9][0-9]*$/.test(r.requiredRaw??'')).at(-1);
   if(prior){pendingFundingRaw=prior.requiredRaw;pendingFundingId=prior.id;bootstrapCheck=false;}
  }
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
    if(bootstrapCheck){
     emit({event:'checking-initial-funds'});
     const balance=await fundingAdapter.account(wallet.address);bootstrapCheck=false;
     if(BigInt(balance.spendableRaw)===0n){pendingFundingRaw='1';emit({event:'initial-funding-required'});}
    }
    let routingPhase='preferred',discoveryConfig=config,purchaseReserve=0n,purchaseHistory=[];
    if(continuous&&!dryRun){
     const balance=await fundingAdapter.account(wallet.address),records=await store.list();
     purchaseHistory=records;
     purchaseReserve=BigInt(continuous.reserveRaw);
     const refundReserve=BigInt(continuous.purchaseReserveRaw??0);
     if(refundReserve>purchaseReserve)purchaseReserve=refundReserve;
     const maximum=BigInt(balance.spendableRaw)-purchaseReserve;
     if(maximum<=0n){emit({event:'purchase-awaiting-refill'});if(once)break;await wait(Math.min(continuous.checkSeconds,30)*1000);continue;}
     routingPhase='continuous';
     discoveryConfig={...config,opening:'offer',directoryFile:continuous.directoryFile,modelPreference:config.bootstrap?.modelPreference??config.modelPreference,channelDurationSeconds:continuous.channelDurationSeconds??600,discoveryCandidatesPerRound:continuous.discoveryCandidatesPerRound??12,pricingConcurrency:continuous.pricingConcurrency??4,quoteBatchSize:continuous.quoteBatchSize??6,directoryRefreshUrl:continuous.directoryRefreshUrl,maximumEscrowRaw:maximum.toString(),paymentFloorRaw:config.bootstrap?.minimumEscrowRaw,...(continuous.purchaseMaxCostRaw?{maximumTotalCostRaw:(maximum<BigInt(continuous.purchaseMaxCostRaw)?maximum:BigInt(continuous.purchaseMaxCostRaw)).toString()}:{}),excludedMiners:[...(config.excludedMiners??[]),...pendingMiners(records,wallet.address),...recentUnavailableMiners(records,wallet.address)]};
     pendingFundingRaw=null;pendingFundingId=null;
    }
    if(config.bootstrap?.enabled&&!continuous){
     const balance=await fundingAdapter.account(wallet.address),records=await store.list();
     routingPhase=bootstrapPhase({config,records,address:wallet.address,spendableRaw:balance.spendableRaw});
     emit({event:'routing-phase',phase:routingPhase,spendableFlop:formatFlop(balance.spendableRaw)});
     if(routingPhase==='bootstrap-pending'){
      emit({event:'bootstrap-payment-unconfirmed'});if(once)break;await wait(config.faucet?.minCheckIntervalSeconds*1000||300000);continue;
     }
     if(routingPhase==='wait-refill'){pendingFundingRaw=config.bootstrap.preferredBalanceRaw;pendingFundingId=null;}
     else if(routingPhase==='bootstrap'){
      discoveryConfig=bootstrapDiscoveryConfig(config);
      if(pendingFundingId){
       const prior=records.find(r=>r.id===pendingFundingId);
       if(prior?.candidate?.routingPhase!=='bootstrap'){
        await store.update(pendingFundingId,r=>{r.status='RESELECT_BOOTSTRAP';});pendingFundingRaw=null;pendingFundingId=null;
       }
      }
      if(BigInt(balance.spendableRaw)===0n)pendingFundingRaw='1';
     }
    }
    if(pendingFundingRaw!==null){
     const supplied=await funding.ensureFunds({wallet,requiredRaw:pendingFundingRaw,adapter:fundingAdapter,signal:fundingAbort.signal});
     if(supplied.ready){
      if(pendingFundingId)await store.update(pendingFundingId,r=>{r.status='RESELECT_AFTER_FUNDING';});
      emit({event:'funds-ready-reselecting',...(pendingFundingId?{id:pendingFundingId}:{})});
      pendingFundingRaw=null;pendingFundingId=null;fundingPauseUntil=0;
      if(config.bootstrap?.enabled)continue;
     }else{
      const next=Date.parse(supplied.nextCheckAt??'');
      fundingPauseUntil=Number.isFinite(next)&&next>Date.now()?next:Date.now()+Math.max(config.retrySeconds,config.faucet?.minCheckIntervalSeconds??300)*1000;
      emit({event:'waiting-for-funds',reason:supplied.reason,...(supplied.causeCode?{causeCode:supplied.causeCode}:{}),...(Number.isSafeInteger(supplied.httpStatus)?{httpStatus:supplied.httpStatus}:{}),nextCheckAt:new Date(fundingPauseUntil).toISOString()});
      if(once||stopping)break;
      continue;
     }
    }
    const benchmark=config.tasks?.queueFile
     ? await queuedTask(root,config.tasks.queueFile,store)
     : (pendingBenchmark??=createTask());
    if(!benchmark){emit({event:'queue-complete'});break;}
    const task32b=benchmark.workloadVersion===4&&Number.isInteger(benchmark.category)&&discoveryConfig.modelPreference.includes(QWEN_32B)
     ? randomTask({category:benchmark.category,tableBytes:13*1024})
     : undefined;
    const found=await discoverMiner({adapter,config:discoveryConfig,root,address:wallet.address,task:benchmark,task32b,history:purchaseHistory,emit});
    const task=found.model===QWEN_32B&&task32b?task32b:benchmark;
    const candidate=(config.bootstrap?.enabled||continuous)?{...found,routingPhase}:found;
    if(stopping)break;
    emit({event:'candidate-selected',miner:candidate.miner,endpoint:candidate.endpoint,model:candidate.model,escrowFlop:formatFlop(candidate.escrowRaw),task:task.kind,mode:dryRun?'dry-run':'live',...(candidate.selection?{selection:candidate.selection}:{})});
    if(dryRun){pendingBenchmark=undefined;emit({event:'dry-run-complete',writes:0});if(once)break;}
    else{
     const result=await executeRecorded({store,candidate,task,paymentAddress:wallet.address,session:async hooks=>{
      const lease=await adapter.connection();let prepared;
      const cancel=async()=>{abortRequested=true;await prepared?.dispose();};cancelActive=cancel;
      try{
       const signPayload=createHeadlessSigner(lease.api,wallet,{maxTipRaw:BigInt(candidate.estimatedPriorityTipRaw??0)});
       prepared=await adapter.prepare({address:wallet.address,miner:candidate.miner,endpoint:candidate.endpoint,model:candidate.model,prompt:task.prompt,maxTokens:task.maxTokens,deferSettlement:!!continuous,maxFeeMultiplierRaw:continuous?0n:undefined,maxDurationSeconds:discoveryConfig.channelDurationSeconds,maxCostRaw:candidate.escrowRaw,totalCostLimitRaw:discoveryConfig.maximumTotalCostRaw,priorityTipRaw:candidate.estimatedPriorityTipRaw,maxFeeRaw:'0',opening:candidate.opening,indexerUrl:discoveryConfig.officialOffers,offerSignature:candidate.offerSignature,offerNonce:candidate.offerNonce}, {...hooks,signPayload});
       if(abortRequested||stopping)throw Error('WALLET_EXECUTION_STOPPED');
       if(continuous){
        await store.update(hooks.id,r=>{r.openingFeeEstimateRaw=prepared.plan.feeEstimateRaw??'0';});
        const balance=await fundingAdapter.account(wallet.address);
        const required=BigInt(candidate.escrowRaw)+BigInt(prepared.plan.feeEstimateRaw??'0')+purchaseReserve;
        if(BigInt(balance.spendableRaw)<required)throw Object.assign(Error('WALLET_BALANCE_INSUFFICIENT'),{requiredRaw:required.toString(),spendableRaw:balance.spendableRaw});
       }
       for(const field of ['modelHash','measuredRoot','decodePolicyHash'])if(prepared.plan[field]?.toLowerCase()!==candidate[field]?.toLowerCase())throw Error('IDENTITY_CHANGED_RESELECT');
       if(prepared.plan.precision!==candidate.precision||prepared.plan.miner!==candidate.miner||prepared.plan.endpoint!==candidate.endpoint)throw Error('IDENTITY_CHANGED_RESELECT');
       let minimum=BigInt(prepared.plan.minimumEscrowRaw)>BigInt(candidate.offerMinimumRaw)?BigInt(prepared.plan.minimumEscrowRaw):BigInt(candidate.offerMinimumRaw);
       if(candidate.paymentFloorRaw&&minimum<BigInt(candidate.paymentFloorRaw))minimum=BigInt(candidate.paymentFloorRaw);
       if((minimum*110n+99n)/100n!==BigInt(candidate.escrowRaw))throw Error('MINIMUM_CHANGED_RESELECT');
       const head=await lease.api.rpc.chain.getFinalizedHead(),header=await lease.api.rpc.chain.getHeader(head);
       const block=BigInt(header.number.toString());
       if(block+64n>=BigInt(candidate.offerExpiry))throw Error('OFFER_EXPIRED_RESELECT');
       if(candidate.workloadGnUpperBound!==undefined){
        const at=await lease.api.at(head);
        const calibration=await benchmarkCalibration(at,candidate.miner,block);
        if(!benchmarkFits(calibration,BigInt(prepared.plan.maxDuration),BigInt(candidate.workloadGnUpperBound))){
         throw Error('BENCHMARK_CAPACITY_TOO_LOW');
        }
       }
       return await prepared.execute();
      }finally{if(cancelActive===cancel)cancelActive=null;try{await prepared?.dispose();}finally{await lease.api.disconnect();}}
     }});
     if(result.status==='WAITING_FUNDS'&&['bootstrap','continuous'].includes(candidate.routingPhase)&&result.spendableRaw!==undefined&&BigInt(result.spendableRaw)>=BigInt(candidate.escrowRaw)){
      result.status='WAITING_FEES';await store.update(result.id,r=>{r.status='WAITING_FEES';});
     }
     emit({event:'job-finished',id:result.id,status:result.status,outputCorrect:result.assessment?.correct??null,finality:result.settlementVerification??'UNVERIFIED'});
     if(result.status!=='RESELECT')pendingBenchmark=undefined;
     if(result.status==='WAITING_FEES'){
      emit({event:'waiting-for-opening-fee',requiredFlop:formatFlop(result.requiredRaw),spendableFlop:formatFlop(result.spendableRaw)});
      if(once||stopping)break;await wait(Math.max(config.retrySeconds,60)*1000);continue;
     }
     if(result.status==='WAITING_FUNDS'){
      if(stopping)break;
      pendingFundingRaw=result.requiredRaw;pendingFundingId=result.id;
      // Retry funding before another discovery round, including after restart.
      continue;
     }
    }
    if(once||stopping)break;
    if(!continuous)await wait(config.intervalSeconds*1000);
   }catch(error){const code=error?.code??error?.message;emit({event:'waiting',reason:typeof code==='string'&&/^[A-Z_]+$/.test(code)?code:'PROVIDER_UNAVAILABLE'});if(once)throw Error('ROUND_NOT_READY');await wait(config.retrySeconds*1000);}
  }
 }finally{fundingAbort.abort();await maintenance?.stop();clearInterval(watcher);process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);try{await adapter.closeConnection();}finally{try{if(fundingAdapter!==adapter)await fundingAdapter.closeConnection();}finally{await release();}}}
}
async function queuedTask(root,file,store){
 const tasks=JSON.parse(await readFile(resolve(root,file),'utf8'));if(!Array.isArray(tasks))throw Error('TASK_QUEUE_INVALID');
 const used=new Set((await store.list()).filter(r=>!['WAITING_FUNDS','RESELECT_AFTER_FUNDING','RESELECT','RESELECT_BOOTSTRAP','WAITING_FEES'].includes(r.status)).map(r=>r.task.id));
 for(const t of tasks){if(typeof t.id!=='string'||typeof t.prompt!=='string'||!t.prompt.trim())throw Error('TASK_QUEUE_INVALID');if(!used.has(t.id))return {...t,kind:'user-task'};}
 return null;
}
