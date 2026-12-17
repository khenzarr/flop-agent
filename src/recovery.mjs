import {decodeAddress} from '@polkadot/util-crypto';
import {createHeadlessSigner} from './session.mjs';
import {freshFinalized,submitForAccount} from './protocol/wallet-sdk.mjs';
import {submitSignedHttp} from './protocol/rpc.mjs';
import {TESTNET_GENESIS} from './protocol/constants.mjs';

const terminal=new Set(['COMPLETE','PAYMENT_REPORTED','REFUNDED','FAILED_ON_CHAIN','UNFUNDED_EXPIRED']);
const sameAddress=(a,b)=>{try{return Buffer.from(decodeAddress(a)).equals(Buffer.from(decodeAddress(b)));}catch{return false;}};
const fail=code=>Object.assign(Error(code),{code});
const raw=/^(0|[1-9][0-9]*)$/;
export function recoveryEraDeath(era,block){
 const mortal=era.isMortalEra?era.asMortalEra:era;
 if(typeof mortal.death!=='function')throw fail('RECOVERY_ERA_INVALID');
 return BigInt(mortal.death(Number(block)).toString());
}
export function cleanupAction({row,channel,height,ackWindow,address}){
 const intent=row.privateIntent;
 if(!intent||intent.genesisHash!==TESTNET_GENESIS||!sameAddress(intent.agent,address)||!sameAddress(row.paymentAddress,address)
  ||!sameAddress(channel?.agent?.toString(),address)||!sameAddress(channel?.miner?.toString(),intent.miner)
  ||channel.modelHash?.toHex?.().toLowerCase()!==intent.modelHash?.toLowerCase()
  ||channel.escrow?.toString()!==intent.escrow)return null;
 const state=channel.state.type,h=BigInt(height);
 if(state==='Open'&&h>BigInt(channel.openedAt.toString())+BigInt(channel.sla.maxDuration.toString()))return 'timeout';
 if(state==='PendingAck'&&h>BigInt(channel.openedAt.toString())+BigInt(ackWindow.toString()))return 'expireForceOpen';
 if(state==='Settling'&&h>BigInt(channel.state.asSettling.challengeEnd.toString()))return 'finalize';
 return null;
}
export function cleanupMaySubmit(recovery,height,now=Date.now()){
 if(!recovery)return true;
 if(recovery.nextAttemptAt&&Date.parse(recovery.nextAttemptAt)>now)return false;
 if(['SUBMITTED','UNKNOWN'].includes(recovery.state))return raw.test(recovery.eraDeath??'')&&BigInt(height)>BigInt(recovery.eraDeath);
 return recovery.state!=='FINALIZED';
}

/** The submitter already located this exact signed hash in a finalized block and filtered its events. */
export function cleanupRefundProof({row,method,result,txHash,block}){
 if(!['timeout','expireForceOpen'].includes(method))return null;
 if(result.txHash?.toHex?.().toLowerCase()!==txHash.toLowerCase())throw fail('RECOVERY_PROOF_MISMATCH');
 const terminalEvent=method==='timeout'?'TimedOutRefunded':'ForceOpenExpired';
 const matches=result.events.filter(({event,phase})=>phase.isApplyExtrinsic&&event.section==='computeChannel'&&event.method===terminalEvent
  &&(typeof event.data[0]==='string'?event.data[0]:event.data[0]?.toHex?.())?.toLowerCase()===row.privateIntent.channelId.toLowerCase());
 if(matches.length!==1)return null;
 const event=matches[0].event,fields=Array.from(event.meta?.fields??[],f=>f.name?.isSome?f.name.unwrap().toString():String(f.name??''));
 const index=fields.length?fields.indexOf('refunded'):method==='timeout'?1:2;
 const amount=index>=0?event.data[index]?.toString():undefined;if(!raw.test(amount??''))throw fail('RECOVERY_PROOF_MISMATCH');
 return {kind:'REFUNDED',classification:'REFUNDED',settlementVerification:'FINALIZED_EXACT',terminalEvent,channelId:row.privateIntent.channelId,
  refundedRaw:amount,txHash,blockHash:result.status.asFinalized.toHex(),finalizedBlock:String(block)};
}

/** One wallet lock, one nonce queue, no inference replay or repeated uncertain broadcast. */
export async function recoverPendingChannels({store,adapter,wallet,reserveRaw='0',signal,limit=16,emit=()=>{},submit=submitSignedHttp}){
 if(signal?.aborted)return;
 const pending=(await store.list()).filter(r=>r.paymentAddress===wallet.address&&r.privateIntent&&r.journal?.some(x=>x.kind==='chain-submit')&&!terminal.has(r.status));
 if(!pending.length)return;
 const {api,sdk}=await adapter.connection();
 try{const completed=await submitForAccount(wallet.address,async()=>{
  if(signal?.aborted)return;
  const view=await freshFinalized(api,sdk,()=>Date.now(),signal);view.at??=await api.at(view.head);
  const h=view.block,chosen=[],seen=new Set();
  // A single finalized storage page checks many jobs without hundreds of historical RPC scans.
  for(let start=0;start<pending.length;start+=32){
   if(signal?.aborted)return;
   const group=pending.slice(start,start+32),values=await view.at.query.computeChannel.channels.multi(group.map(r=>r.privateIntent.channelId));
   for(let i=0;i<group.length;i++){
    const row=group[i];if(!values[i].isSome)continue;const channel=values[i].unwrap(),state=channel.state.type;
    if(state==='Closed'){
     if(row.cleanupObservedState!=='Closed')await store.update(row.id,r=>{r.cleanupObservedState='Closed';delete r.nextReconcileAt;});
     continue;
    }
    const method=cleanupAction({row,channel,height:h,ackWindow:view.at.consts.computeChannel.ackWindow,address:wallet.address});
    if(!method||seen.has(row.privateIntent.channelId)||!cleanupMaySubmit(row.recovery,h))continue;
    seen.add(row.privateIntent.channelId);chosen.push({row,method});
   }
  }
  chosen.sort((a,b)=>Number(b.method==='finalize')-Number(a.method==='finalize')||a.row.createdAt.localeCompare(b.row.createdAt));
  const batch=chosen.slice(0,chosen[0]?.row.recovery?.failures?1:limit);if(!batch.length)return;
  const calls=batch.map(({row,method})=>api.tx.computeChannel[method](row.privateIntent.channelId));
  const tx=api.tx.utility.batchAll(calls),nonce=(await api.rpc.system.accountNextIndex(wallet.address)).toString();
  const fee=BigInt((await tx.paymentInfo(wallet.address,{tip:0,nonce})).partialFee.toString()),account=await view.at.query.system.account(wallet.address);
  if(batch.every(({method})=>method!=='finalize')){
   const refundable=batch.reduce((total,{row})=>total+BigInt(row.privateIntent.escrow),0n);
   if(fee>=refundable){emit({event:'channel-cleanup-waiting',reason:'REFUND_FEE_EXCEEDS_ESCROW',channels:batch.length});return;}
  }
  const frozen=BigInt(account.data.frozen?.toString()??'0'),ed=BigInt(view.at.consts.balances.existentialDeposit.toString());
  if(BigInt(account.data.free.toString())-(frozen>ed?frozen:ed)<fee+BigInt(reserveRaw)){emit({event:'channel-cleanup-waiting',reason:'FEE_BALANCE_LOW',channels:batch.length});return;}
  const signing=await freshFinalized(api,sdk,()=>Date.now(),signal);
  if(signing.specVersion!==view.specVersion)throw fail('WALLET_RUNTIME_CHANGED');
  const era=api.registry.createType('ExtrinsicEra',{current:Number(signing.block),period:64}),eraDeath=recoveryEraDeath(era,signing.block);
  const external={signPayload:createHeadlessSigner(api,wallet)};
  if(signal?.aborted)return;
  await tx.signAsync(wallet.address,{signer:external,nonce,blockHash:signing.head,era,tip:0});
  const after=await freshFinalized(api,sdk,()=>Date.now(),signal),best=BigInt((await api.rpc.chain.getHeader()).number.toString());
  if(after.specVersion!==signing.specVersion||best>=eraDeath||(await api.rpc.system.accountNextIndex(wallet.address)).toString()!==nonce)throw fail('WALLET_APPROVAL_EXPIRED');
  const txHash=tx.hash.toHex(),at=new Date().toISOString();
  for(const {row,method}of batch)await store.update(row.id,r=>{r.recovery={state:'SUBMITTED',failures:r.recovery?.failures??0,method,txHash,eraBirth:String(signing.block),eraDeath:String(eraDeath),accountNonce:nonce,submittedAt:at,batchSize:batch.length,feeEstimateRaw:fee.toString()};r.journal.push({kind:'channel-cleanup-submit',method,txHash,at});});
  emit({event:'channel-cleanup-submitted',channels:batch.length,txHash,feeEstimateRaw:fee.toString()});
  try{
   const result=await submit({api,tx,fromBlock:signing.block,eraDeath,maxWaitMs:60000});
   for(const{row}of batch)await store.update(row.id,r=>{r.recovery.state='FINALIZED';r.recovery.blockHash=result.status.asFinalized.toHex();r.cleanupObservedState='Closed';delete r.nextReconcileAt;});
   emit({event:'channel-cleanup-finalized',channels:batch.length,txHash});
   return {channels:batch.length,txHash,batch,result};
  }catch(error){
   const rejected=['TRANSACTION_FINALIZED_FAILED','TRANSACTION_EXPIRED_UNINCLUDED'].includes(error.code);
   for(const{row}of batch)await store.update(row.id,r=>{r.recovery.state=rejected?'REJECTED':'UNKNOWN';r.recovery.errorCode=rejected?error.code:'RPC_SUBMISSION_UNCONFIRMED';if(rejected){r.recovery.failures=(r.recovery.failures??0)+1;r.recovery.nextAttemptAt=new Date(Date.now()+Math.min(21600000,60000*2**Math.min(r.recovery.failures-1,9))).toISOString();}});
   emit({event:'channel-cleanup-waiting',reason:rejected?error.code:'RPC_SUBMISSION_UNCONFIRMED',channels:batch.length,txHash});
  }
 });
  if(completed){
   // Reuse the exact finalized receipt: do not reread an entire block for each refund in this same batch.
   const block=(await api.rpc.chain.getHeader(completed.result.status.asFinalized)).number.toString();
   for(const{row,method}of completed.batch)try{
    const observation=cleanupRefundProof({row,method,result:completed.result,txHash:completed.txHash,block})
     ??await adapter.reconcile({intent:{...row.privateIntent,scanFrom:block},claim:row.privateClaim,locateClosed:false});
    if(observation.settlementVerification==='FINALIZED_EXACT')await store.update(row.id,r=>{r.observation=observation;r.settlementVerification='FINALIZED_EXACT';r.status=observation.kind==='REFUNDED'?'REFUNDED':typeof r.output==='string'?'COMPLETE':'PAYMENT_REPORTED';r.settledObservedAt=new Date().toISOString();delete r.nextReconcileAt;});
   }catch{/* The independent history monitor completes interrupted reads. */}
   return {channels:completed.channels,txHash:completed.txHash};
  }
 }finally{await api.disconnect();}
}
