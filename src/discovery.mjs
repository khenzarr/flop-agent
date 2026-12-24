import {randomBytes,randomInt} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {decodeAddress,encodeAddress} from '@polkadot/util-crypto';
import {u8aToHex} from '@polkadot/util';
import {inferencePriorityTip} from './protocol/constants.mjs';
import {Store} from './store.mjs';
import {assertMinerCapacity,offerNonceUsedAtBest} from './protocol/rpc.mjs';
import {benchmarkCalibration, benchmarkFits, benchmarkWorkBound, QWEN_32B, QWEN_32B_DIRECTORY_HINT} from './benchmark.mjs';
import {computeChannel,listDirectSessionOffers} from '@flop-labs/sdk';
import {createMinerFetch,normalizeMinerEndpoint} from './protocol/wallet-network.mjs';
const sdkEntry=import.meta.resolve('@flop-labs/sdk');
const {createDirectSessionRuntime}=await import(new URL('./compute-channel/direct-session-chain.js',sdkEntry));
const admission=await import(new URL('./miner-admission.js',sdkEntry));

const directoryCursors=new Map(),directoryRefreshes=new Map();
export function selectScanPool(directory,config,scope='default'){
 const size=config.discoveryCandidatesPerRound;if(!config.directoryRefreshUrl||directory.length<=size)return directory.slice(0,size);
 const offset=(directoryCursors.get(scope)??0)%directory.length;directoryCursors.set(scope,(offset+size)%directory.length);return [...directory.slice(offset),...directory.slice(0,offset)].slice(0,size);
}
export const markupMinimum = value => (BigInt(value)*110n+99n)/100n;
export function verifyEndpointEvidence(proof,expected,identity){
 const backend=proof?.model_identity?.backend_model_name;
 if(typeof backend!=='string')return undefined;
 return admission.verifySessionInfoProof(proof,{...expected,modelIdentityHash:admission.modelIdentityHash({...identity,backendModelName:backend})});
}
const accountKey=value=>Buffer.from(decodeAddress(value)).toString('hex');
const compareRaw=(a,b)=>a<b?-1:a>b?1:0;
const safeReason=error=>new Set(['MODEL_IDENTITY_MISMATCH','NO_VERIFIED_OFFER','ENDPOINT_PROOF_INVALID','CAPACITY_UNAVAILABLE','MINER_CAPACITY_FULL_RESELECT','MINER_CAPACITY_UNAVAILABLE_RESELECT','OFFER_EXPIRED','OFFER_NONCE_USED','BOOTSTRAP_PRICE_TOO_HIGH','WALLET_BUDGET_TOO_LOW','BENCHMARK_MODEL_ARCH_UNVERIFIED','BENCHMARK_CAPACITY_TOO_LOW','BENCHMARK_CONTEXT_TOO_LARGE','OPENING_COST_TOO_HIGH']).has(error?.message)?error.message:'PROVIDER_UNAVAILABLE';
export function normalizeDirectory(body,config){
 if(!Array.isArray(body?.data))throw Error('DIRECTORY_INVALID');
 const excluded=new Set((config.excludedMiners??[]).map(value=>{try{return accountKey(value);}catch{return '';}}));
 const candidates=[],seen=new Set();
 for(const row of body.data){
  try{
   const original=row.offer?.miner,model=row.model_slug,endpoint=normalizeMinerEndpoint(row.endpoint);
   if(typeof original!=='string'||typeof model!=='string'||excluded.has(accountKey(original)))continue;
   const miner=encodeAddress(decodeAddress(original),42);
   if(!config.modelPreference.includes(model))continue;
   if(!/^0x[0-9a-f]{64}$/i.test(row.offer.modelHash)||!Number.isInteger(row.offer.precision)||row.offer.precision<0||row.offer.precision>5)continue;
   const modelHash=row.offer.modelHash.toLowerCase(),precision=row.offer.precision;
   const key=miner+'|'+model+'|'+modelHash+'|'+precision+'|'+endpoint;
   if(!seen.has(key)){seen.add(key);candidates.push({key,miner,model,endpoint,modelHash,precision});}
  }catch{}
 }
 if(config.directoryRefreshUrl)return candidates;
 return candidates.sort((a,b)=>config.modelPreference.indexOf(a.model)-config.modelPreference.indexOf(b.model)||a.key.localeCompare(b.key));
}
export function mergeRecentDirectory(seed,body,config={}){
 const identities=new Map(seed.data.map(r=>[r.model_slug,r.offer]));
 if(config.modelPreference?.includes(QWEN_32B)&&!identities.has(QWEN_32B))identities.set(QWEN_32B,QWEN_32B_DIRECTORY_HINT);
 const recent=(body.miners??[]).filter(r=>typeof r.address==='string'&&typeof r.endpoint==='string'&&Number(r.settled1h)>0&&Number(r.successRate24h)>=0.8).sort((a,b)=>Number(b.settled1h)-Number(a.settled1h));
 const rows=[];for(const row of recent)for(const model of row.models??[]){const known=identities.get(model);if(known)rows.push({model_slug:model,endpoint:row.endpoint,offer:{...known,miner:row.address}});}
 return {data:[...rows,...seed.data]};
}
export function directoryFromHistory(seed,records){
 const rows=[],seen=new Set();
 for(const r of [...records].sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)))){
  const c=r.candidate;if(r.status!=='COMPLETE'||r.settlementVerification!=='FINALIZED_EXACT'||!c)continue;
  const key=c.miner+'|'+c.model+'|'+c.endpoint;if(seen.has(key))continue;seen.add(key);
  rows.push({model_slug:c.model,endpoint:c.endpoint,offer:{miner:c.miner,modelHash:c.modelHash,precision:c.precision}});
 }
 return {data:[...rows,...seed.data]};
}
async function getDirectory(config,root){
 if(config.directoryFile){
  let seed=JSON.parse(await readFile(resolve(root,config.directoryFile),'utf8'));
  seed=directoryFromHistory(seed,await new Store(root).list());
  if(config.directoryRefreshUrl){
   // Analytics are discovery hints only; a slow optional feed must not stall purchases.
   const key=root+'|'+config.directoryRefreshUrl;
   let cached=directoryRefreshes.get(key);if(!cached){cached={checkedAt:0,body:null,pending:null};directoryRefreshes.set(key,cached);}
   if(!cached.pending&&Date.now()-cached.checkedAt>=30000){
    cached.checkedAt=Date.now();
    cached.pending=(async()=>{try{const response=await fetch(config.directoryRefreshUrl,{redirect:'error',signal:AbortSignal.timeout(20000)});if(!response.ok){await response.body?.cancel();return;}const text=await response.text();if(Buffer.byteLength(text)<=2*1024*1024){const body=JSON.parse(text);if(Array.isArray(body.miners))cached.body=body;}}catch{}finally{cached.pending=null;}})();
   }
   if(cached.body)try{return mergeRecentDirectory(seed,cached.body,config);}catch{cached.body=null;}
  }
  return seed;
 }
 const response=await fetch(config.endpointDirectory,{redirect:'error',signal:AbortSignal.timeout(30000)});
 if(!response.ok)throw Error('DIRECTORY_UNAVAILABLE');
 const text=await response.text();if(Buffer.byteLength(text)>2*1024*1024)throw Error('DIRECTORY_TOO_LARGE');return JSON.parse(text);
}
async function mapConcurrent(values,limit,work){
 const output=new Array(values.length);let cursor=0;
 await Promise.all(Array.from({length:Math.min(limit,values.length)},async()=>{for(;;){const index=cursor++;if(index>=values.length)return;output[index]=await work(values[index]);}}));
 return output;
}
export function compareVerifiedQuotes(a,b,modelPreference=[]){
 if(a.estimatedTotalCostRaw&&b.estimatedTotalCostRaw){
  const aCost=BigInt(a.estimatedTotalCostRaw),bCost=BigInt(b.estimatedTotalCostRaw);
  const aWork=BigInt(a.workloadGnUpperBound??1),bWork=BigInt(b.workloadGnUpperBound??1);
  const aRate=BigInt(a.deliveryRatePpm??1000000),bRate=BigInt(b.deliveryRatePpm??1000000);
  const order=compareRaw(bWork*bRate*aCost,aWork*aRate*bCost)||compareRaw(aCost,bCost);
  if(order)return order;
 }
 return compareRaw(BigInt(a.escrowRaw),BigInt(b.escrowRaw))
  ||compareRaw(BigInt(b.workloadGnUpperBound??0),BigInt(a.workloadGnUpperBound??0))
  ||modelPreference.indexOf(a.model)-modelPreference.indexOf(b.model)||a.key.localeCompare(b.key);
}
/** Price every candidate in the configured directory-round, then probe endpoints cheapest-first.
 * Directory amounts are never used as prices: only the SDK-verified official terms and chain floor count.
 * Dependencies permit deterministic provider fixtures; production always uses the official SDK defaults.
 */
// Reward quote efficiency by the recent fraction of paid attempts that settled.
function recentDeliveryRates(records, now=Date.now()){
 const cutoff=now-6*3600000, byMiner=new Map();
 for(const row of records){
  if(row.task?.workloadVersion!==4||!row.candidate?.miner||Date.parse(row.createdAt)<cutoff)continue;
  if(!row.journal?.some(event=>event.kind==='chain-submit'))continue;
  const settled=row.settlementVerification==='FINALIZED_EXACT'&&row.observation?.kind==='SETTLED';
  const failed=['FAILED_ON_CHAIN','REFUNDED'].includes(row.status)
    ||(row.status==='UNKNOWN'&&row.errorCode==='WALLET_MINER_HTTP_REFUSED');
  if(!settled&&!failed)continue;
  const key=row.candidate.miner+'|'+row.candidate.model;
  const stat=byMiner.get(key)??{completed:3,attempts:4};
  stat.attempts++;
  if(settled)stat.completed++;
  byMiner.set(key,stat);
 }
 return byMiner;
}

async function estimateOpeningFee(api,address,nonce,signed,identity,escrow,tip=0n){
 const [method,args]=computeChannel.offerOpenCall({
  offer:signed.offer,minerSignature:signed.minerSignature,
  measuredRoot:identity.measuredRoot,decodePolicyHash:identity.decodePolicyHash,
  // Fixed-width placeholders preserve call size. paymentInfo never broadcasts.
  agentKey:new Uint8Array(32),agentSignature:new Uint8Array(64),escrow,
 });
 const fee=await api.tx.computeChannel[method](...args).paymentInfo(address,{tip,nonce});
 return BigInt(fee.partialFee.toString());
}

export async function readOpeningPriorityTip(api,head,block){
 const earlier=await Promise.all(Array.from({length:Number(block<3n?block:3n)},(_,index)=>api.rpc.chain.getBlockHash(block-BigInt(index+1))));
 const blocks=await Promise.all([head,...earlier].map(hash=>api.rpc.chain.getBlock(hash)));
 const tips=blocks.flatMap(({block})=>block.extrinsics)
  .filter(tx=>tx.isSigned&&tx.method.section==='computeChannel'&&['openChannelWithOffer','openChannelWithProfiledOffer'].includes(tx.method.method))
  .map(tx=>BigInt(tx.tip.toString())).sort(compareRaw);
 return tips.length?tips[Math.min(tips.length-1,Math.floor(tips.length*0.75))]:inferencePriorityTip(2n*10n**18n);
}

export async function discover({adapter,config,root,address,task,task32b,history=[],emit=()=>{},dependencies={}}){
 const readDirectory=dependencies.getDirectory??getDirectory;
 const createRuntime=dependencies.createRuntime??createDirectSessionRuntime;
 const readOffers=dependencies.listOffers??listDirectSessionOffers;
 const fetchProof=dependencies.fetchProof??((row,challenge)=>admission.fetchSessionInfoProof(row.endpoint,challenge,createMinerFetch(row.endpoint,{allowProof:true}),2));
 const verifyProof=dependencies.verifyProof??verifyEndpointEvidence;
 const estimateFee=dependencies.estimateOpeningFee??estimateOpeningFee;
 const directory=normalizeDirectory(await readDirectory(config,root),config).filter(row=>accountKey(row.miner)!==accountKey(address));
 if(!directory.length)throw Error('NO_ENDPOINT_CANDIDATES');
 const pool=selectScanPool(directory,config,root);
 const optimizeCost=config.opening==='offer'&&config.maximumTotalCostRaw!==undefined;
 if(optimizeCost&&task32b&&!pool.some(row=>row.model===QWEN_32B)){
  const preferred=directory.find(row=>row.model===QWEN_32B);
  if(preferred)pool[pool.length-1]=preferred;
 }
 const delivery=optimizeCost?recentDeliveryRates(history):new Map();
 const strategy=optimizeCost?'highest-estimated-gn-per-total-cost':'lowest-verified-escrow';
 emit({event:'price-scan-started',strategy,directoryCandidates:directory.length,pricedCandidates:pool.length,concurrency:config.pricingConcurrency??4});
 const batchSize=optimizeCost?pool.length:(config.quoteBatchSize??pool.length);if(!Number.isSafeInteger(batchSize)||batchSize<1)throw Error('DISCOVERY_BATCH_INVALID');
 const {api,sdk,view}=await adapter.connection();
 const started=Date.now();let priced=0,verified=0;
 const identities=new Map(),terms=new Map(),capacities=new Map(),workBounds=new Map(),calibrations=new Map();
 const longBenchmark=task?.workloadVersion===4;
 let feeNonce,priorityTarget;
 const memo=(map,key,action)=>{if(!map.has(key))map.set(key,Promise.resolve().then(action));return map.get(key);};
 try{
  const head=view?.head??await api.rpc.chain.getFinalizedHead();
  const at=view?.at??await api.at(head);
  const block=view?.block??BigInt((await api.rpc.chain.getHeader(head)).number.toString());
  const tariff=BigInt(at.consts.computeChannel.unconsentedReservationTariff.toString());
  const maximum=BigInt(at.consts.computeChannel.maxUnconsentedSessionBlocks.toString());
  if(tariff<=0n||maximum<=0n)throw Error('CAPACITY_UNAVAILABLE');
  // The SDK verifies each listing against the same finalized pricing snapshot.
  // Fresh nonce, expiry and endpoint proof checks still run before a candidate is returned.
  let offerHeader;
  const offerApi={genesisHash:api.genesisHash,at:async h=>h===head?at:api.at(h),rpc:{chain:{getFinalizedHead:async()=>head,getHeader:async h=>h===head?(offerHeader??=api.rpc.chain.getHeader(head)):api.rpc.chain.getHeader(h)}}};
  for(let offset=0;offset<pool.length;offset+=batchSize){
  const batch=pool.slice(offset,offset+batchSize);priced+=batch.length;
  const quotes=(await mapConcurrent(batch,config.pricingConcurrency??4,async row=>{
   try{
    const identityKey=row.model+'|'+row.modelHash+'|'+row.precision;
    const resolved=await memo(identities,identityKey,async()=>{
     const runtime=await createRuntime({api,signer:{address},miner:row.miner,endpoint:row.endpoint,model:row.model,via:'force',maxFlop:1n,maxDurationSeconds:config.channelDurationSeconds});
     const identity=await runtime.resolveIdentity();
     if(u8aToHex(identity.modelHash).toLowerCase()!==row.modelHash||identity.precision!==row.precision)throw Error('MODEL_IDENTITY_MISMATCH');
     if(runtime.maxDuration<=0n||runtime.maxDuration>maximum)throw Error('CAPACITY_UNAVAILABLE');
     return {identity,duration:runtime.maxDuration};
    });
    const {identity,duration}=resolved;
    const listing=await memo(terms,row.miner+'|'+identityKey,()=>readOffers({api:offerApi,indexerUrl:config.officialOffers,miner:row.miner,modelHash:identity.modelHash,precision:identity.precision,maxFlop:(1n<<128n)-1n}));
    let pricedOffers=listing.offers.filter(s=>!s.offer.forward&&s.offer.maxDuration>=duration&&s.offer.expiry>block+64n&&s.offer.minEscrow>0n);
    if(!pricedOffers.length)throw Error('NO_VERIFIED_OFFER');
    const workBound=longBenchmark ? await memo(workBounds,identityKey,()=>benchmarkWorkBound(at,identity,row.model===QWEN_32B&&task32b?task32b:task)) : undefined;
    if(workBound!==undefined){
      const calibration=await memo(calibrations,row.miner,()=>benchmarkCalibration(at,row.miner,block));
      pricedOffers=pricedOffers.filter(({offer})=>benchmarkFits(calibration,config.opening==='offer'?offer.maxDuration:duration,workBound));
      if(!pricedOffers.length)throw Error('BENCHMARK_CAPACITY_TOO_LOW');
    }
    pricedOffers.sort((a,b)=>compareRaw(a.offer.minEscrow,b.offer.minEscrow));
    const cheapest=pricedOffers.filter(s=>s.offer.minEscrow===pricedOffers[0]?.offer.minEscrow);
    const signed=cheapest.length?cheapest[randomInt(cheapest.length)]:undefined;
    if(!signed)throw Error('NO_VERIFIED_OFFER');
    const capacity=await memo(capacities,row.miner,()=>sdk.readMinerCapacity(api,row.miner,head));
    if(!capacity?.fits||capacity.rate<=0n)throw Error('CAPACITY_UNAVAILABLE');
    const forceMinimum=capacity.rate*duration*tariff;
    let minimum=config.opening==='offer'?signed.offer.minEscrow:(signed.offer.minEscrow>forceMinimum?signed.offer.minEscrow:forceMinimum);
    if(config.maximumMinimumRaw&&minimum>BigInt(config.maximumMinimumRaw))throw Error('BOOTSTRAP_PRICE_TOO_HIGH');
    if(config.paymentFloorRaw&&minimum<BigInt(config.paymentFloorRaw))minimum=BigInt(config.paymentFloorRaw);
    const escrow=markupMinimum(minimum);
    if(config.maximumEscrowRaw&&escrow>BigInt(config.maximumEscrowRaw))throw Error('WALLET_BUDGET_TOO_LOW');
    let cost;
    if(optimizeCost){
      const nonce=await (feeNonce??=api.rpc.system.accountNextIndex(address));
      const fallbackTip=inferencePriorityTip(config.maximumTotalCostRaw);
      let tip=fallbackTip===0n?0n:await (priorityTarget??=readOpeningPriorityTip(api,head,block));
      let networkFee=await estimateFee(api,address,nonce.toString(),signed,identity,escrow,tip);
      const tipRoom=BigInt(config.maximumTotalCostRaw)-escrow-networkFee;
      if(tipRoom<0n)throw Error('OPENING_COST_TOO_HIGH');
      if(tip>tipRoom){tip=tipRoom;networkFee=await estimateFee(api,address,nonce.toString(),signed,identity,escrow,tip);}
      const fee=networkFee+tip;
      const total=escrow+fee;
      if(total>BigInt(config.maximumTotalCostRaw))throw Error('OPENING_COST_TOO_HIGH');
      const stats=delivery.get(row.miner+'|'+row.model);
      const deliveryRatePpm=stats?Math.floor(1000000*stats.completed/stats.attempts):750000;
      cost={estimatedPriorityTipRaw:tip.toString(),estimatedOpeningFeeRaw:fee.toString(),estimatedTotalCostRaw:total.toString(),deliveryRatePpm};
    }
    return {...row,identity,signed,...cost,...(workBound===undefined?{}:{workloadGnUpperBound:workBound.toString()}),...(config.paymentFloorRaw?{paymentFloorRaw:config.paymentFloorRaw}:{}),measuredRoot:u8aToHex(identity.measuredRoot),decodePolicyHash:u8aToHex(identity.decodePolicyHash),minimumRaw:minimum.toString(),offerMinimumRaw:signed.offer.minEscrow.toString(),forceMinimumRaw:forceMinimum.toString(),escrowRaw:escrow.toString(),offerNonce:signed.offer.nonce.toString(),registryModel:identity.registryModel,registryVersion:identity.registryVersion,offerExpiry:signed.offer.expiry.toString(),offerSignature:u8aToHex(signed.minerSignature),enclaveKey:u8aToHex(signed.offer.enclaveKey)};
   }catch(error){emit({event:'candidate-unavailable',miner:row.miner,model:row.model,reason:safeReason(error)});return null;}
  })).filter(Boolean).sort((a,b)=>compareVerifiedQuotes(a,b,config.modelPreference));
  verified+=quotes.length;
  emit({event:'price-comparison',strategy,directoryCandidates:directory.length,pricedCandidates:priced,verifiedQuotes:verified,scope:batchSize<pool.length?'verified-price-batch':'configured-directory-round',elapsedMs:Date.now()-started});
  for(const quote of quotes){
   try{
    if(await offerNonceUsedAtBest(api,quote.miner,quote.offerNonce))throw Error('OFFER_NONCE_USED');
    const challenge=Uint8Array.from(randomBytes(32));
    const proof=await fetchProof(quote,challenge);
    if(!verifyProof(proof,{challenge,genesisHash:api.genesisHash.toU8a(),account:decodeAddress(quote.miner),enclaveKey:quote.signed.offer.enclaveKey},quote.identity))throw Error('ENDPOINT_PROOF_INVALID');
    // A slow comparison/probe must not select a quote that has already expired.
    const latestHead=await api.rpc.chain.getFinalizedHead();
    const latestBlock=BigInt((await api.rpc.chain.getHeader(latestHead)).number.toString());
    if(BigInt(quote.offerExpiry)<=latestBlock+64n)throw Error('OFFER_EXPIRED');
    await assertMinerCapacity(api,sdk,quote.miner,await api.rpc.chain.getBlockHash());
    if(await offerNonceUsedAtBest(api,quote.miner,quote.offerNonce))throw Error('OFFER_NONCE_USED');
    const {identity,signed,...candidate}=quote;
    return {...candidate,backendModelName:proof?.model_identity?.backend_model_name,verifiedAt:new Date().toISOString(),endpointAuthorization:'signed-enclave-proof-bound-to-miner-signed-offer',opening:config.opening??'force',rewardEligibility:'UNVERIFIED',selection:{strategy,directoryCandidates:directory.length,pricedCandidates:priced,verifiedQuotes:verified,scope:batchSize<pool.length?'verified-price-batch':'configured-directory-round',elapsedMs:Date.now()-started}};
   }catch(error){emit({event:'candidate-unavailable',miner:quote.miner,model:quote.model,reason:safeReason(error)});}
  }
  }
  throw Error('NO_VERIFIED_SERVING_MINER');
 }finally{await api.disconnect();}
}
