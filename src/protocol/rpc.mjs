import {ApiPromise,HttpProvider} from '@polkadot/api';
import {TESTNET_GENESIS} from './constants.mjs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const fail=(code,retryable=false)=>Object.assign(Error(code),{code,retryable});
export const RPC_ENDPOINTS=['https://flop-testnet-rpc.publicnode.com','https://testnet.flop.network/'];
export function createRpcRouter({endpoints=RPC_ENDPOINTS,fetcher=fetch,now=Date.now,pause=sleep,spacingMs=150}={}){
 const nodes=endpoints.map(url=>({url,verified:false,verification:null,until:0}));let sequence=0,slot=Promise.resolve(),lastStart=0;
 async function request(node,method,params){
  const permit=slot.catch(()=>{}).then(async()=>{const delay=lastStart+spacingMs-now();if(delay>0)await pause(delay);lastStart=now();});slot=permit;await permit;
  let response;try{response=await fetcher(node.url,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++sequence,method,params}),signal:AbortSignal.timeout(15000)});}catch{node.until=now()+30000;throw fail('RPC_NETWORK_UNAVAILABLE',true);}
  if(!response.ok){const hint=response.headers.get('retry-after'),seconds=/^\d+$/.test(hint??'')?Number(hint):30;node.until=now()+Math.max(30000,seconds*1000);await response.body?.cancel();throw fail(response.status===429?'RPC_RATE_LIMITED':'RPC_HTTP_UNAVAILABLE',response.status===429||response.status>=500);}
  let body;try{body=await response.json();}catch{throw fail('RPC_RESPONSE_INVALID',true);}
  if(body.error){
   const code=body.error.code;
   // AlreadyImported is ambiguous. Other explicit pool rejections never accepted this submission.
   if(method==='author_submitExtrinsic'&&[1010,1011,1012,1014,1015,1016,1017,1018].includes(code)){
    const detail=typeof body.error.data==='string'?body.error.data.toLowerCase():'';
    const reason=detail.includes('bad signature')?'BAD_SIGNATURE':detail.includes('outdated')?'STALE_NONCE'
     :detail.includes('future')?'FUTURE_NONCE':detail.includes('payment')||detail.includes('pay some fees')?'PAYMENT'
     :({1011:'UNKNOWN_VALIDITY',1012:'BANNED',1014:'PRIORITY_TOO_LOW',1015:'POOL_FULL',1016:'DROPPED'})[code]??'INVALID';
    throw Object.assign(fail('RPC_TRANSACTION_REJECTED'),{rpcErrorCode:code,rpcReason:reason});
   }
   const rate=/rate|too many/i.test(String(body.error.message??''));
   if(rate)node.until=now()+30000;
   throw fail(rate?'RPC_RATE_LIMITED':'RPC_RESPONSE_ERROR',rate);
  }
  if(!Object.hasOwn(body,'result'))throw fail('RPC_RESPONSE_INVALID',true);return body.result;
 }
 async function verify(node){
  if(node.verified)return;if(node.until>now())throw fail('RPC_COOLDOWN',true);
  node.verification??=request(node,'chain_getBlockHash',[0]).then(genesis=>{if(genesis?.toLowerCase()!==TESTNET_GENESIS)throw fail('NETWORK_IDENTITY_UNVERIFIED');node.verified=true;}).finally(()=>{node.verification=null;});
  return node.verification;
 }
 // The public read replica can retain a transaction that the official ingress has not received.
 const submitNodes=[...nodes.filter(node=>node.url===RPC_ENDPOINTS[1]),...nodes.filter(node=>node.url!==RPC_ENDPOINTS[1])];
 const isRead=method=>/^(chain_get|state_get|state_query|state_call$|payment_query)/.test(method)||['rpc_methods','system_chain','system_name','system_version','system_properties','system_health','system_accountNextIndex'].includes(method);
 return {async send(method,params=[]){
  const write=method==='author_submitExtrinsic';if(!write&&!isRead(method))throw fail('RPC_METHOD_REFUSED');
  let last=fail('RPC_UNAVAILABLE',true);
  for(const node of write||method==='system_accountNextIndex'?submitNodes:nodes){
   if(node.until>now())continue;
   try{await verify(node);}catch(e){last=e;if(!e.retryable)throw e;continue;}
   if(write){try{return await request(node,method,params);}catch(error){if(error.code==='RPC_TRANSACTION_REJECTED')throw error;throw fail('RPC_SUBMISSION_UNCONFIRMED');}}
   try{return await request(node,method,params);}catch(e){last=e;if(!e.retryable)throw e;}
  }
  throw last;
 }};
}
export async function connectResilientReadApi(){
 const router=createRpcRouter();
 const provider=new HttpProvider(RPC_ENDPOINTS[0]);provider.send=(method,params)=>router.send(method,params);
 const pending=ApiPromise.create({provider,noInitWarn:true,throwOnConnect:true});let timer,expired=false;
 pending.then(api=>{if(expired)void api.disconnect();},()=>{});
 try{
  const api=await Promise.race([pending,new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(fail('RPC_CONNECT_TIMEOUT'));},60000);})]);
  if(api.genesisHash.toHex().toLowerCase()!==TESTNET_GENESIS){await api.disconnect();throw fail('NETWORK_IDENTITY_UNVERIFIED');}
  return api;
 }catch(e){await provider.disconnect();throw e;}finally{clearTimeout(timer);}
}
/** Read the current best state. Finalized storage can lag a recently consumed offer. */
export async function offerNonceUsedAtBest(api,miner,nonce){
 const value=await api.query.computeChannel.usedOfferNonces(miner,BigInt(nonce));
 if(typeof value?.isSome!=='boolean')throw fail('RPC_RESPONSE_INVALID');
 return value.isSome;
}

/** Use the SDK's reservation accounting at an explicit best block, never its finalized default. */
export async function assertMinerCapacity(api,sdk,miner,bestHash){
 let capacity;
 try{
  if(!bestHash)throw fail('RPC_RESPONSE_INVALID');
  capacity=await sdk.readMinerCapacity(api,miner,bestHash);
 }catch{
  throw fail('MINER_CAPACITY_UNAVAILABLE_RESELECT');
 }
 if(capacity?.fits===true&&typeof capacity.rate==='bigint'&&capacity.rate>0n)return;
 if(['fully_reserved','too_many_reservations'].includes(capacity?.reason))throw fail('MINER_CAPACITY_FULL_RESELECT');
 throw fail('MINER_CAPACITY_UNAVAILABLE_RESELECT');
}

/** A lost send response is reconciled by reading; the signed transaction is never sent twice. */
export async function submitSignedHttp({api,tx,fromBlock,eraDeath,pause=sleep,now=Date.now,maxWaitMs=180000,onAccepted}){
 const expected=tx.hash.toHex();let next=BigInt(fromBlock),lastHead=-1n,lastError,started=now(),accepted=false;
 try{const submitted=await api.rpc.author.submitExtrinsic(tx.toHex());if(submitted.toHex().toLowerCase()!==expected.toLowerCase())throw fail('RPC_SUBMITTED_HASH_MISMATCH');accepted=true;}
 catch(e){if(e.code==='RPC_TRANSACTION_REJECTED')throw e;lastError=e;}
 if(accepted)await onAccepted?.({txHash:expected,status:'RPC_ACCEPTED'});
 for(;;){
  if(now()-started>maxWaitMs)throw Object.assign(fail('RPC_SUBMISSION_UNCONFIRMED'),{txHash:expected});
  try{
   const head=await api.rpc.chain.getFinalizedHead(),header=await api.rpc.chain.getHeader(head),height=BigInt(header.number.toString());
   if(height<lastHead)throw fail('RPC_FINALITY_REGRESSED');lastHead=height;
   const stop=height<BigInt(eraDeath)?height:BigInt(eraDeath);
   for(;next<=stop;next++){
    const hash=await api.rpc.chain.getBlockHash(next),block=await api.rpc.chain.getBlock(hash);
    const index=block.block.extrinsics.findIndex(x=>x.hash.toHex().toLowerCase()===expected.toLowerCase());if(index<0)continue;
    const at=await api.at(hash),events=(await at.query.system.events()).filter(x=>x.phase.isApplyExtrinsic&&x.phase.asApplyExtrinsic.toNumber()===index);
    if(events.some(x=>x.event.section==='system'&&x.event.method==='ExtrinsicFailed'))throw Object.assign(fail('TRANSACTION_FINALIZED_FAILED'),{txHash:expected,blockHash:hash.toHex()});
    if(!events.some(x=>x.event.section==='system'&&x.event.method==='ExtrinsicSuccess'))throw fail('RPC_TRANSACTION_EVENT_MISSING');
    return {txHash:tx.hash,status:{isFinalized:true,asFinalized:hash},events};
   }
   if(height>=BigInt(eraDeath))throw Object.assign(fail('TRANSACTION_EXPIRED_UNINCLUDED'),{txHash:expected,expiredUnincluded:true});
   lastError=undefined;
  }catch(e){if(['TRANSACTION_FINALIZED_FAILED','TRANSACTION_EXPIRED_UNINCLUDED','RPC_TRANSACTION_EVENT_MISSING','RPC_FINALITY_REGRESSED'].includes(e.code))throw e;lastError=e;}
  await pause(lastError?5000:1000);
 }
}
