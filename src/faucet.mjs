import {mkdir,open,readFile,rename} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {claimTestnetAgentFunds,d10AgentClaimMessage,D10_FAUCET_GENESIS_HASH} from '@flop-labs/sdk';
import {claimAsyncAgentFunds} from './faucet-async.mjs';
import {decodeAddress,encodeAddress} from '@polkadot/util-crypto';
export const FAUCET_ENDPOINT='https://faucet.flop.network';
const queues=new Map();
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const decimal=/^(0|[1-9][0-9]*)$/;
const failure=code=>Object.assign(new Error(code),{code});
const balanceFailure=error=>{const code=error?.code??error?.message;return {ready:false,reason:'FAUCET_BALANCE_UNAVAILABLE',...(['WALLET_RUNTIME_UNSUPPORTED','NETWORK_IDENTITY_UNVERIFIED','WALLET_NETWORK_UNAVAILABLE','WALLET_SDK_PIN_MISMATCH'].includes(code)?{causeCode:code}:{})};};
const time=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?Date.parse(value):null;
function retryMilliseconds(value,now){
 if(typeof value!=='string')return 0;
 if(/^\d+$/.test(value)){const n=Number(value);return Number.isSafeInteger(n)?n*1000:0;}
 const at=Date.parse(value);return Number.isFinite(at)?Math.max(0,at-now):0;
}
function positiveWhole(value){
 const text=String(value??'');
 if(!decimal.test(text)||BigInt(text)<=0n||BigInt(text)>BigInt(Number.MAX_SAFE_INTEGER))return null;
 return Number(text);
}
function publicReason(value,fallback='FAUCET_REFUSED'){
 return typeof value==='string'&&/^[a-z][a-z0-9_]{1,79}$/.test(value)?value:fallback;
}

const nonceText=value=>typeof value==='string'&&/^(0|[1-9][0-9]{0,18})$/.test(value);
const isoTime=value=>typeof value==='string'&&time(value)!==null&&new Date(value).toISOString()===value;
const signatureHex=value=>typeof value==='string'&&/^0x(?:[0-9a-f]{128}|[0-9a-f]{130}|[0-9a-f]{132})$/i.test(value);
const activeStatuses=new Set(['PREPARED','SUBMITTING','UNKNOWN','ACCEPTED_PENDING','ACCEPTED_FINALIZED','REFUSED']);
function validAccounts(accounts){
 for(const [address,account]of Object.entries(accounts)){
  try{if(encodeAddress(decodeAddress(address),42)!==address)return false;}catch{return false;}
  if(!account||typeof account!=='object'||Array.isArray(account)||!nonceText(account.lastNonce)
   ||!(account.nextCheckAt===null||isoTime(account.nextCheckAt)))return false;
  if(account.lastAcceptedAt!==undefined&&!isoTime(account.lastAcceptedAt))return false;
  if(account.lastAcceptedNonce!==undefined&&(!nonceText(account.lastAcceptedNonce)||BigInt(account.lastAcceptedNonce)>BigInt(account.lastNonce)))return false;
  if(account.cooldownSeconds!==undefined&&(!Number.isSafeInteger(account.cooldownSeconds)||account.cooldownSeconds<=0))return false;
  if(account.requiresAttention!==undefined){const item=account.requiresAttention;if(!item||!['fix_request','report_to_operator'].includes(item.action)||!isoTime(item.since)||typeof item.reason!=='string'||!/^([a-z][a-z0-9_]{1,79}|FAUCET_REFUSED)$/.test(item.reason))return false;}
  const active=account.active;
  if(active===null)continue;
  if(!active||typeof active!=='object'||Array.isArray(active)||!activeStatuses.has(active.status)
   ||!nonceText(active.nonce)||BigInt(active.nonce)>BigInt(account.lastNonce)
   ||!(active.signature===null||signatureHex(active.signature))
   ||!isoTime(active.createdAt)||!Number.isSafeInteger(active.attempts)||active.attempts<0)return false;
  if(active.lastAttemptAt!==undefined&&!isoTime(active.lastAttemptAt))return false;
  if(['SUBMITTING','ACCEPTED_PENDING','ACCEPTED_FINALIZED'].includes(active.status)&&active.signature===null)return false;
  if(active.lastResult!==undefined){
   const result=active.lastResult;
   if(!result||typeof result!=='object'||!['accepted','refused','unavailable','unknown'].includes(result.outcome))return false;
   if(result.txHash!==undefined&&!/^0x[0-9a-f]{64}$/i.test(result.txHash))return false;
   if(result.reportedTransferStatus!==undefined&&!['included','finalized'].includes(result.reportedTransferStatus))return false;
  }
 }
 return true;
}

export class AutoFaucet {
 constructor({root,config={},emit=()=>{},now=()=>Date.now(),claim=claimAsyncAgentFunds,fetcher=globalThis.fetch}={}){
  this.path=resolve(root??'.','.local','faucet-state.json');
  this.config={enabled:true,endpoint:FAUCET_ENDPOINT,minCheckIntervalSeconds:300,timeoutMs:30000,...config};
  if(typeof this.config.endpoint!=='string'||this.config.endpoint.replace(/\/+$/,'')!==FAUCET_ENDPOINT
   ||!Number.isSafeInteger(this.config.minCheckIntervalSeconds)||this.config.minCheckIntervalSeconds<1
   ||!Number.isSafeInteger(this.config.timeoutMs)||this.config.timeoutMs<1)throw failure('FAUCET_CONFIG_INVALID');
  this.config.endpoint=FAUCET_ENDPOINT;this.emit=emit;this.now=now;this.claim=claim;this.fetcher=fetcher;
 }
 async _read(){
  try{
   const state=JSON.parse(await readFile(this.path,'utf8'));
   if(state?.version!==1||!state.accounts||typeof state.accounts!=='object'||Array.isArray(state.accounts)||!validAccounts(state.accounts))throw failure('FAUCET_STATE_INVALID');
   return state;
  }catch(error){if(error.code==='ENOENT')return {version:1,accounts:{}};throw failure('FAUCET_STATE_INVALID');}
 }
 async _save(state){
  const directory=resolve(this.path,'..');await mkdir(directory,{recursive:true,mode:0o700});
  const temporary=this.path+'.'+randomUUID()+'.tmp',file=await open(temporary,'wx',0o600);
  try{await file.writeFile(JSON.stringify(state)+'\n');await file.sync();}finally{await file.close();}
  for(let attempt=0;;attempt++){
   try{await rename(temporary,this.path);break;}
   catch(error){if(process.platform!=='win32'||!['EPERM','EACCES','EBUSY'].includes(error.code)||attempt>=20)throw failure('FAUCET_STATE_UNAVAILABLE');await sleep(Math.min(20*(attempt+1),200));}
  }
  try{const dir=await open(directory,'r');try{await dir.sync();}finally{await dir.close();}}catch{}
 }
 async ensureFunds(options){
  const previous=queues.get(this.path)??Promise.resolve();
  const pending=previous.catch(()=>{}).then(()=>this._ensure(options));queues.set(this.path,pending);
  try{return await pending;}finally{if(queues.get(this.path)===pending)queues.delete(this.path);}
 }
 async _ensure({wallet,requiredRaw,adapter,signal,claimWhenEligible=false}){
  if(!wallet||typeof wallet.address!=='string'||!decimal.test(String(requiredRaw??'')))throw failure('FAUCET_REQUEST_INVALID');
  const required=BigInt(requiredRaw);let address;
  try{const key=decodeAddress(wallet.address);if(key.length!==32)throw Error();address=encodeAddress(key,42);}catch{throw failure('FAUCET_REQUEST_INVALID');}
  const stopped=()=>signal?.aborted===true;
  if(stopped())return {ready:false,reason:'AGENT_STOPPED'};
  const getBalance=async()=>{
   const balance=await adapter.account(address);
   if(!decimal.test(balance?.spendableRaw??''))throw failure('FAUCET_BALANCE_UNAVAILABLE');
   return BigInt(balance.spendableRaw);
  };
  let available=0n;
  // An eligibility claim does not spend wallet funds and must not depend on an unrelated RPC read.
  if(!claimWhenEligible)try{available=await getBalance();}catch(error){return balanceFailure(error);}
  // Sufficient finalized spendable funds never need a faucet call or wallet signature.
  if(available>=required&&!claimWhenEligible)return {ready:true};
  if(this.config.enabled!==true)return {ready:false,reason:'FAUCET_DISABLED'};
  const state=await this._read(),account=state.accounts[address]??={lastNonce:'0',nextCheckAt:null,active:null};
  const now=this.now(),interval=this.config.minCheckIntervalSeconds*1000;
  const attentionFields=()=>account.requiresAttention?{requiresAttention:true,action:account.requiresAttention.action,serverReason:account.requiresAttention.reason}:{};
  const wait=async(reason,at=now+interval)=>{
   account.nextCheckAt=new Date(Math.max(now+1,at)).toISOString();account.lastReason=reason;
   await this._save(state);
   const result={ready:false,reason,nextCheckAt:account.nextCheckAt,...attentionFields()};
   this.emit({event:'faucet-waiting',reason,nextCheckAt:result.nextCheckAt,...attentionFields()});return result;
  };
  const reviewLocalCooldown=account.active?.status==='ACCEPTED_FINALIZED'&&account.lastReason==='FAUCET_FUNDS_BELOW_REQUIRED'&&account.nextCheckSource!=='server'&&time(account.lastAcceptedAt)!==null&&now>=time(account.lastAcceptedAt)+interval;
  if(time(account.nextCheckAt)>now&&!reviewLocalCooldown)return {ready:false,reason:account.lastReason??'FAUCET_COOLDOWN',...(Number.isSafeInteger(account.active?.lastResult?.httpStatus)?{httpStatus:account.active.lastResult.httpStatus}:{}),nextCheckAt:account.nextCheckAt,...attentionFields()};
  if(stopped())return {ready:false,reason:'AGENT_STOPPED'};
  let limits;
  try{
   const response=await this.fetcher(FAUCET_ENDPOINT+'/limits',{method:'GET',redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(this.config.timeoutMs)]):AbortSignal.timeout(this.config.timeoutMs)});
   if(!response.ok){await response.body?.cancel();return wait(response.status===429?'FAUCET_RATE_LIMITED':'FAUCET_LIMITS_UNAVAILABLE',now+Math.max(interval,retryMilliseconds(response.headers.get('retry-after'),now)));}
   const text=await response.text();if(Buffer.byteLength(text)>256*1024)return wait('FAUCET_LIMITS_INVALID');
   limits=JSON.parse(text);
  }catch{if(stopped())return {ready:false,reason:'AGENT_STOPPED'};return wait('FAUCET_LIMITS_UNAVAILABLE');}
  if(limits?.network!=='testnet'||limits.claimService?.genesisHash?.toLowerCase()!==D10_FAUCET_GENESIS_HASH
   ||limits.stale===true)return wait('FAUCET_IDENTITY_UNVERIFIED');
  const lane=limits.faucet?.agent,cooldown=positiveWhole(lane?.cooldownSeconds);
  const spendRollover=lane?.rolloverRequiresSpend===true&&Number(lane?.refillSpendMultiplier)>0;
  if(reviewLocalCooldown&&!spendRollover&&time(account.nextCheckAt)>now)return {ready:false,reason:account.lastReason,nextCheckAt:account.nextCheckAt};
  if(!cooldown||!positiveWhole(lane?.grantFlop)||!positiveWhole(lane?.refillFlop)||!positiveWhole(lane?.rolling24HourCapFlop))return wait('FAUCET_LIMITS_INVALID');
  account.cooldownSeconds=cooldown;
  this.policy={refillRaw:(BigInt(lane.refillFlop)*10n**18n).toString(),cooldownSeconds:cooldown};
  const savedClaim=account.active;
  const pollReceipt=savedClaim&&['SUBMITTING','UNKNOWN','ACCEPTED_PENDING'].includes(savedClaim.status)
   &&typeof savedClaim.receipt==='string'&&savedClaim.receipt.length>0&&savedClaim.receipt.length<=8192
   &&!/[\x00-\x20\x7f]/.test(savedClaim.receipt);
  if(!pollReceipt){
   if(limits.signingHeld===true)return wait('FAUCET_SIGNING_HELD');
   if(limits.faucet?.status!=='open'||limits.faucet?.funded===false||limits.claimService?.indexerReady===false)return wait('FAUCET_UNAVAILABLE');
   const shared=limits.faucet?.dailyCap;
   if(shared&&String(shared.remainingFlop)==='0')return wait('FAUCET_SHARED_CAP',Math.max(now+interval,time(shared.nextFreeAt)??0));
  }
  let active=account.active;
  const unresolved=active&&['PREPARED','SUBMITTING','UNKNOWN','ACCEPTED_PENDING'].includes(active.status);
  if(!unresolved){
   // An accepted finalized server response is still not independently labelled a
   // verified grant. Its cooldown nevertheless prevents another funding request.
   const eligible=time(account.lastAcceptedAt);
   if(!spendRollover&&eligible!==null&&now<eligible+cooldown*1000)return wait('FAUCET_COOLDOWN',eligible+cooldown*1000);
   let last;
   try{if(!decimal.test(account.lastNonce??''))throw Error();last=BigInt(account.lastNonce);}catch{throw failure('FAUCET_STATE_INVALID');}
   const clock=BigInt(Math.max(0,Math.floor(now))),nonce=(clock>last?clock:last+1n).toString();
   if(nonce.length>19)throw failure('FAUCET_NONCE_EXHAUSTED');
   active={nonce,status:'PREPARED',signature:null,createdAt:new Date(now).toISOString(),attempts:0};
   account.lastNonce=nonce;account.active=active;
   await this._save(state); // Must finish before signing and before the SDK can POST.
  }
  if(!decimal.test(active.nonce??'')||active.nonce.length>19)throw failure('FAUCET_STATE_INVALID');
  if(active.receipt!==undefined&&(typeof active.receipt!=='string'||active.receipt.length>8192||/[\x00-\x20\x7f]/.test(active.receipt)))throw failure('FAUCET_STATE_INVALID');
  if(active.signature!==null&&active.signature!==undefined&&!signatureHex(active.signature))throw failure('FAUCET_STATE_INVALID');
  if(stopped())return {ready:false,reason:'AGENT_STOPPED'};
  const expected=Buffer.from(d10AgentClaimMessage(address,active.nonce),'utf8');
  let result;
  try{
   result=await this.claim(address,{endpoint:FAUCET_ENDPOINT,nonce:active.nonce,timeout:this.config.timeoutMs,signal,fetcher:this.fetcher,receipt:active.receipt,saveReceipt:async receipt=>{active.receipt=receipt;await this._save(state);},sign:async message=>{
    if(stopped())throw failure('AGENT_STOPPED');
    if(!Buffer.from(message).equals(expected))throw failure('FAUCET_SIGNING_PAYLOAD_MISMATCH');
    if(!active.signature){
     if(typeof wallet.sign!=='function'||wallet.isLocked)throw failure('WALLET_LOCKED');
     const signature=await wallet.sign(Uint8Array.from(message),{withType:true});
     const hex=typeof signature==='string'?signature:'0x'+Buffer.from(signature).toString('hex');
     if(!signatureHex(hex))throw failure('FAUCET_SIGNATURE_INVALID');
     active.signature=hex;
    }
    active.status='SUBMITTING';active.attempts++;active.lastAttemptAt=new Date(this.now()).toISOString();
    await this._save(state); // Exact signature survives a crash/unknown POST outcome.
    if(stopped())throw failure('AGENT_STOPPED');
    return active.signature;
   }});
  }catch{result={outcome:'unknown'};}
  if(stopped()&&active.status==='PREPARED')return {ready:false,reason:'AGENT_STOPPED'};
  const outcome=['accepted','refused','unavailable','unknown'].includes(result?.outcome)?result.outcome:'unknown';
  active.lastResult={outcome,...(/^0x[0-9a-f]{64}$/i.test(result?.txHash??'')?{txHash:result.txHash}:{}),
   ...(['included','finalized'].includes(result?.transferStatus)?{reportedTransferStatus:result.transferStatus}:{}),
   ...(result?.queue==='busy'?{queue:'busy'}:{}),
   ...(Number.isSafeInteger(result?.status)?{httpStatus:result.status}:{}),
   ...(/^[a-z][a-z0-9_]{1,79}$/.test(result?.reason??'')?{reason:result.reason}:{})};
  let next=now+interval,reason;
  for(const hint of [result?.nextEligibleAt,result?.nextFreeAt])next=Math.max(next,time(hint)??0);
  if(Number.isFinite(result?.retryAfterSeconds)&&result.retryAfterSeconds>=0)next=Math.max(next,now+result.retryAfterSeconds*1000);
  if(outcome==='accepted'&&result.success===true){
   delete account.requiresAttention;
   active.status=result.transferStatus==='finalized'?'ACCEPTED_FINALIZED':'ACCEPTED_PENDING';
   account.lastAcceptedAt??=new Date(now).toISOString();
   // For a new accepted claim replace the prior grant time; idempotent replay of
   // this same nonce must not extend the account cooldown indefinitely.
   if(account.lastAcceptedNonce!==active.nonce){account.lastAcceptedAt=new Date(now).toISOString();account.lastAcceptedNonce=active.nonce;}
   if(active.status==='ACCEPTED_FINALIZED'&&!spendRollover)next=Math.max(next,time(account.lastAcceptedAt)+cooldown*1000);
   reason='FAUCET_FUNDS_BELOW_REQUIRED';
   this.emit({event:'faucet-claim-accepted',txHash:result.txHash,transferStatus:result.transferStatus,nextCheckAt:new Date(next).toISOString()});
  }else if(outcome==='refused'||outcome==='unavailable'){
   const definitiveUnpaid=['transfer_failed','transfer_preparation_failed','signing_held'].includes(result.reason)||(result.reason==='faucet_busy'&&result.queue!=='busy');
   active.status=(unresolved||result.queue==='busy')&&!definitiveUnpaid?'UNKNOWN':'REFUSED';
   reason=publicReason(result.reason,outcome==='unavailable'?'FAUCET_UNAVAILABLE':'FAUCET_REFUSED');
   // Eligibility/spend failures have no reason to be hammered every short loop.
   if(['agent_daily_cap','cooldown','agent_cooldown'].includes(result.reason)&&!result.nextEligibleAt&&!result.retryAfterSeconds)next=Math.max(next,now+cooldown*1000);
   if(result.status===429&&!result.retryAfterSeconds&&!result.nextEligibleAt&&!result.nextFreeAt)next=Math.max(next,now+interval);
   if(result.reason==='agent_spend_missing'){delete account.requiresAttention;}
   else if(['fix_request','report_to_operator'].includes(result.action)){
    account.requiresAttention={action:result.action,reason:publicReason(result.reason),since:new Date(now).toISOString()};
    next=Math.max(next,now+cooldown*1000);
    reason=result.action==='fix_request'?'FAUCET_REQUEST_NEEDS_ATTENTION':'FAUCET_OPERATOR_ATTENTION_REQUIRED';
   }else if(result.action==='retry_later')delete account.requiresAttention;
  }else{active.status='UNKNOWN';reason='FAUCET_OUTCOME_UNKNOWN';}
  account.nextCheckSource=(result?.nextEligibleAt||result?.nextFreeAt||result?.retryAfterSeconds)?'server':'local';
  account.nextCheckAt=new Date(next).toISOString();account.lastReason=reason;
  await this._save(state);
  // Funding acceptance alone says nothing about available spending funds.
  try{available=await getBalance();}catch(error){return {...balanceFailure(error),outcome,nextCheckAt:account.nextCheckAt};}
  if(available>=required){this.emit({event:'faucet-balance-ready',outcome,...(result?.txHash?{txHash:result.txHash}:{})});return {ready:true,outcome,nextCheckAt:account.nextCheckAt};}
  this.emit({event:'faucet-waiting',reason,...(result?.queue==='busy'?{queue:'busy'}:{}),
   ...(Number.isSafeInteger(result?.status)?{httpStatus:result.status}:{}),nextCheckAt:account.nextCheckAt,...attentionFields()});
  return {ready:false,reason,...(result?.queue==='busy'?{queue:'busy'}:{}),
   ...(Number.isSafeInteger(result?.status)?{httpStatus:result.status}:{}),nextCheckAt:account.nextCheckAt,...attentionFields()};
 }
}
