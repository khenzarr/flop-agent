import {test} from 'node:test';
import assert from 'node:assert/strict';
import {encodeAddress} from '@polkadot/util-crypto';
import {computeChannel} from '@flop-labs/sdk';
import {randomTask} from '../src/tasks.mjs';
import {discover,markupMinimum,normalizeDirectory} from '../src/discovery.mjs';
const hash='0x'+'44'.repeat(32),bytes=Uint8Array.from(Buffer.from(hash.slice(2),'hex'));
const codec=value=>({toString:()=>String(value)});
const address=seed=>encodeAddress(new Uint8Array(32).fill(seed),42);
function fixture(items,{limit=100}={}){
 const counters={offers:[],proofs:[],disconnect:0,identity:0,capacities:[],active:0,maxActive:0};
 const identities=new Map(items.map(item=>[item.model??'model/first',{requestedSlug:item.model??'model/first',registryModel:'Fixture',registryVersion:'1',modelHash:bytes,precision:2,measuredRoot:bytes,decodePolicyHash:bytes}]));
 const records=items.map((item,i)=>({...item,miner:item.miner??address(i+10),model:item.model??'model/first',endpoint:item.endpoint??'https://miner'+i+'.example'}));
 const byMiner=new Map(records.map(item=>[item.miner,item]));
 const config={modelPreference:['model/first','model/second'],excludedMiners:[],discoveryCandidatesPerRound:limit,channelDurationSeconds:10,officialOffers:'https://official.example'};
 const head={toHex:()=>hash},best={toHex:()=> '0x'+'55'.repeat(32)},at={consts:{computeChannel:{unconsentedReservationTariff:codec(1),maxUnconsentedSessionBlocks:codec(1000)}}};
 at.query={computeChannel:{usedOfferNonces:async miner=>({isSome:byMiner.get(miner).used===true||(byMiner.get(miner).usedAfterProof===true&&counters.proofs.includes(miner))})}};
 const api={at:async()=>at,query:{computeChannel:{usedOfferNonces:async miner=>({
  isSome:byMiner.get(miner).usedAtBest===true||(await at.query.computeChannel.usedOfferNonces(miner)).isSome,
 })}},genesisHash:{toU8a:()=>bytes},rpc:{system:{accountNextIndex:async()=>codec(0)},chain:{getFinalizedHead:async()=>head,getBlockHash:async()=>best,getBlock:async()=>({block:{extrinsics:[]}}),getHeader:async()=>({number:codec(100)})}},disconnect:async()=>{counters.disconnect++;}};
 const adapter={connection:async()=>({api,view:{head,at,block:100n},sdk:{readMinerCapacity:async(_api,miner,blockHash)=>{
  counters.capacities.push(miner);
  const item=byMiner.get(miner);
  if(blockHash===best&&item.fullAtBest)return {fits:false,rate:1n,reason:'fully_reserved'};
  return {fits:item.fits!==false,rate:item.rate??1n};
 }}})};
 const dependencies={
  getDirectory:async()=>({data:records.map(item=>({model_slug:item.model,endpoint:item.endpoint,offer:{miner:item.miner,modelHash:hash,precision:2,minEscrow:item.hint??'1'}}))}),
  createRuntime:async opts=>({maxDuration:10n,resolveIdentity:async()=>{counters.identity++;return identities.get(opts.model);}}),
  listOffers:async query=>{
   counters.offers.push(query.miner);counters.active++;counters.maxActive=Math.max(counters.maxActive,counters.active);
   await new Promise(resolve=>setImmediate(resolve));counters.active--;
   const item=byMiner.get(query.miner);
   if(item.refused)throw Error('PUBLIC_FIXTURE_FAILURE');
   return {offers:[{offer:{miner:item.miner,minEscrow:BigInt(item.minimum),maxDuration:10n,expiry:item.expiry??1000n,enclaveKey:bytes,nonce:1n},minerSignature:new Uint8Array(64).fill(1)}]};
  },
  fetchProof:async quote=>{counters.proofs.push(quote.miner);return byMiner.get(quote.miner).proof!==false;},
  verifyProof:value=>value,
 };
 const emit=[];
 return {records,counters,config,api,dependencies,at,run:task=>discover({adapter,config,task,root:'.',address:address(99),emit:e=>emit.push(e),dependencies}),emit};
}
test('selection compares miners instead of accepting first valid directory row or unsigned price hint',async()=>{
 const h=fixture([{minimum:15n*10n**18n,hint:'1'},{minimum:850n*10n**16n,hint:'999999999999999999999'},{minimum:899n*10n**16n}]);
 const selected=await h.run();
 assert.equal(selected.miner,h.records[1].miner);assert.equal(selected.escrowRaw,'9350000000000000000');
 assert.equal(h.counters.offers.length,3);assert.deepEqual(h.counters.proofs,[h.records[1].miner]);assert.equal(h.counters.identity,1);assert.equal(h.counters.disconnect,1);
 assert.equal(selected.selection.strategy,'lowest-verified-escrow');assert.equal(selected.selection.verifiedQuotes,3);
});
test('actual chain floor can make a cheap signed offer more expensive than another miner',async()=>{
 const h=fixture([{minimum:1n,rate:100n},{minimum:300n,rate:1n}]);
 const selected=await h.run();assert.equal(selected.miner,h.records[1].miner);assert.equal(selected.forceMinimumRaw,'10');assert.equal(selected.escrowRaw,'330');
});
test('unready cheapest endpoint falls back in ascending price order without probing more expensive candidates',async()=>{
 const h=fixture([{minimum:1000n},{minimum:100n,proof:false},{minimum:200n}]);
 const selected=await h.run();assert.equal(selected.miner,h.records[2].miner);
 assert.deepEqual(h.counters.proofs,[h.records[1].miner,h.records[2].miner]);
 assert.ok(h.emit.some(e=>e.reason==='ENDPOINT_PROOF_INVALID'));
});
test('prices above Number safe integer range retain exact ordering and upward rounding',async()=>{
 const h=fixture([{minimum:9007199254740993n},{minimum:9007199254740992n}]);
 const selected=await h.run();assert.equal(selected.miner,h.records[1].miner);assert.equal(selected.escrowRaw,markupMinimum(9007199254740992n).toString());
});
test('lower payment takes priority over model preference; preference resolves equal-price ties',async()=>{
 const lower=fixture([{minimum:1000n,model:'model/first'},{minimum:200n,model:'model/second'}]);assert.equal((await lower.run()).model,'model/second');
 const tied=fixture([{minimum:200n,model:'model/second'},{minimum:200n,model:'model/first'}]);assert.equal((await tied.run()).model,'model/first');
});
test('own funding account, expired terms and unavailable capacity never become candidates to fund',async()=>{
 const h=fixture([{minimum:1n,miner:address(99)},{minimum:2n,expiry:99n},{minimum:3n,fits:false},{minimum:400n}]);
 const selected=await h.run();assert.equal(selected.miner,h.records[3].miner);
 assert.ok(!h.counters.offers.includes(address(99)));assert.deepEqual(h.counters.proofs,[h.records[3].miner]);
});

test('an offer with less than the mortal inclusion window remaining is skipped before funding',async()=>{
 const h=fixture([{minimum:1n,expiry:164n},{minimum:200n,expiry:200n}]);
 const selected=await h.run();assert.equal(selected.miner,h.records[1].miner);
 assert.deepEqual(h.counters.proofs,[h.records[1].miner]);
});
test('quote work is bounded to four concurrent providers, and selection scope reports the configured pool',async()=>{
 const h=fixture(Array.from({length:10},(_,i)=>({minimum:BigInt(100+i)})),{limit:7});
 const selected=await h.run();assert.equal(h.counters.offers.length,7);assert.ok(h.counters.maxActive<=4);assert.equal(selected.selection.directoryCandidates,10);assert.equal(selected.selection.pricedCandidates,7);
});
test('same miner slug and endpoint with different hash or precision are distinct identity hints',()=>{
 const item={offer:{miner:address(10),modelHash:hash,precision:2},model_slug:'model/first',endpoint:'https://miner.example'};
 const rows=normalizeDirectory({data:[item,{...item,offer:{...item.offer,modelHash:'0x'+'55'.repeat(32)}},{...item,offer:{...item.offer,precision:1}}]},{modelPreference:['model/first']});
 assert.equal(rows.length,3);
});


test('bootstrap rejects an expensive chain floor and applies the configured starter payment floor',async()=>{
 const h=fixture([{minimum:1n,rate:20n},{minimum:40n},{minimum:150n}]);
 h.config.maximumMinimumRaw='100';h.config.paymentFloorRaw='100';
 const row=await h.run();assert.equal(row.miner,h.records[1].miner);assert.equal(row.escrowRaw,'110');assert.equal(row.paymentFloorRaw,'100');
 assert.ok(h.emit.some(e=>e.reason==='BOOTSTRAP_PRICE_TOO_HIGH'));
});

test('offer opening prices the consented minimum without the unrelated unconsented reservation tariff',async()=>{
 const h=fixture([{minimum:100n,rate:10000n},{minimum:200n,rate:1n}]);h.config.opening='offer';const r=await h.run();assert.equal(r.miner,h.records[0].miner);assert.equal(r.escrowRaw,'110');assert.equal(r.opening,'offer');
});

import {selectScanPool} from '../src/discovery.mjs';
test('live scans rotate through the full directory without exceeding the quote-round size',()=>{
 const rows=[1,2,3,4,5],c={directoryRefreshUrl:'https://flop.trackingport.com/api/miners',discoveryCandidatesPerRound:3};assert.deepEqual(selectScanPool(rows,c,'rotation-fixture'),[1,2,3]);assert.deepEqual(selectScanPool(rows,c,'rotation-fixture'),[4,5,1]);assert.deepEqual(selectScanPool(rows,c,'rotation-fixture'),[2,3,4]);
});


test('a nonce consumed ahead of finality skips the cheapest miner in the same comparison',async()=>{
 const h=fixture([{minimum:100n,usedAtBest:true},{minimum:200n},{minimum:300n}]);
 assert.equal((await h.at.query.computeChannel.usedOfferNonces(h.records[0].miner)).isSome,false);
 const selected=await h.run();assert.equal(selected.miner,h.records[1].miner);assert.deepEqual(h.counters.proofs,[h.records[1].miner]);assert.equal(h.counters.offers.length,3);assert.ok(h.emit.some(e=>e.reason==='OFFER_NONCE_USED'));
});
test('a minimizer skips a 32B quote whose best-block reservation ledger has filled',async()=>{
 const model='qwen/qwen3-32b-fp8';
 const h=fixture([{minimum:100n,model,fullAtBest:true},{minimum:200n,model},{minimum:300n}]);
 h.config.modelPreference.unshift(model);
 const selected=await h.run();
 assert.equal(selected.miner,h.records[1].miner);
 assert.equal(selected.model,model);
 assert.deepEqual(h.counters.proofs,[h.records[0].miner,h.records[1].miner]);
 assert.ok(h.emit.some(event=>event.reason==='MINER_CAPACITY_FULL_RESELECT'));
});
test('an offer consumed during endpoint proof also falls through without returning a stale funding candidate',async()=>{
 const h=fixture([{minimum:100n,usedAfterProof:true},{minimum:200n}]);
 assert.equal((await h.run()).miner,h.records[1].miner);assert.deepEqual(h.counters.proofs,[h.records[0].miner,h.records[1].miner]);assert.equal(h.counters.offers.length,2);
});


test('fast discovery returns the cheapest fresh quote in the first successful batch',async()=>{
 const h=fixture([{minimum:300n},{minimum:200n},{minimum:400n},{minimum:100n}]);h.config.quoteBatchSize=3;
 const row=await h.run();assert.equal(row.miner,h.records[1].miner);assert.equal(h.counters.offers.length,3);
 assert.equal(row.selection.scope,'verified-price-batch');assert.equal(row.selection.pricedCandidates,3);
});

test('an unusable fast batch continues through the remaining pool without an empty-round retry',async()=>{
 const h=fixture([{minimum:100n,used:true},{minimum:200n,proof:false},{minimum:400n},{minimum:300n}]);h.config.quoteBatchSize=2;
 const row=await h.run();assert.equal(row.miner,h.records[3].miner);assert.equal(h.counters.offers.length,4);
 assert.equal(row.selection.pricedCandidates,4);assert.equal(row.selection.verifiedQuotes,4);
});

test('shared pricing snapshot keeps official offer nonce checks pinned and fresh proof checks independent',async()=>{
 const h=fixture([{minimum:100n},{minimum:200n},{minimum:300n}]);
 let headReads=0,headerReads=0,bestNonceReads=0;const getHead=h.api.rpc.chain.getFinalizedHead,getHeader=h.api.rpc.chain.getHeader,offers=h.dependencies.listOffers;
 h.api.rpc.chain.getFinalizedHead=async()=>{headReads++;return getHead();};h.api.rpc.chain.getHeader=async()=>{headerReads++;return getHeader();};
 const readBest=h.api.query.computeChannel.usedOfferNonces;
 h.api.query.computeChannel.usedOfferNonces=async(...args)=>{bestNonceReads++;return readBest(...args);};
 h.dependencies.listOffers=async query=>{const head=await query.api.rpc.chain.getFinalizedHead();await query.api.at(head);await query.api.rpc.chain.getHeader(head);return offers(query);};
 const row=await h.run();assert.equal(row.miner,h.records[0].miner);
 assert.equal(headReads,1);assert.equal(headerReads,2);assert.equal(bestNonceReads,2);
});

test('long workloads skip a cheaper offer that cannot close within its calibrated lifetime', async () => {
 const model='qwen/qwen3-4b';
 const h=fixture([{minimum:100n,model},{minimum:110n,model}]);
 h.config.modelPreference=[model];
 h.config.opening='offer';
 const commitment=computeChannel.archHash({
  dModel:2560n,dFfn:9728n,nHeads:32n,nLayer:36n,nKvHeads:8n,dHead:128n,
  nVocab:151936n,nExperts:1n,nActiveExperts:1n,gatedMlp:true,tiedEmbeddings:true,
 });
 h.at.query.modelRegistry={modelArchHashes:async()=>({
  isSome:true,unwrap:()=>({toHex:()=> '0x'+Buffer.from(commitment).toString('hex')}),
 })};
 h.at.consts.hwCalibration={calibrationLeaseBlocks:codec(1000)};
 h.at.query.hwCalibration={benchmarkBurstCaps:async miner=>({
  isSome:true,unwrap:()=>({acceptedAt:codec(80),capGflopsPerSec:codec(miner===h.records[0].miner?1000:100000)}),
 })};
 const found=await h.run(randomTask({category:0}));
 assert.equal(found.miner,h.records[1].miner);
 assert.equal(found.escrowRaw,'121');
 assert.deepEqual(h.counters.proofs,[h.records[1].miner]);
 assert.ok(h.emit.some(event=>event.reason==='BENCHMARK_CAPACITY_TOO_LOW'));
});
test('total-cost routing rejects expensive fees and ranks viable quotes by combined cost',async()=>{
 const h=fixture([{minimum:100n},{minimum:200n},{minimum:300n},{minimum:400n}]);
 h.config.opening='offer';
 h.config.maximumTotalCostRaw='750';
 const fees=new Map(h.records.map((row,index)=>[row.miner,[700n,320n,70n,100n][index]]));
 h.dependencies.estimateOpeningFee=async(_api,_payer,_nonce,signed)=>fees.get(signed.offer.miner);
 const chosen=await h.run();
 assert.equal(chosen.miner,h.records[2].miner);
 assert.equal(chosen.escrowRaw,'330');
 assert.equal(chosen.estimatedTotalCostRaw,'400');
 assert.equal(chosen.selection.strategy,'highest-estimated-gn-per-total-cost');
 assert.ok(h.emit.some(e=>e.reason==='OPENING_COST_TOO_HIGH'));
});

test('capped discovery uses observed included opening tips instead of a fixed tiny tip',async()=>{
 const h=fixture([{minimum:500000000000000000n}]);
 h.config.opening='offer';h.config.maximumTotalCostRaw='2000000000000000000';
 h.dependencies.estimateOpeningFee=async()=>1000000000000000000n;
 h.api.rpc.chain.getBlock=async()=>({block:{extrinsics:[100000000000000000n,150000000000000000n,200000000000000000n,250000000000000000n].map(tip=>({
  isSigned:true,method:{section:'computeChannel',method:'openChannelWithProfiledOffer'},tip:codec(tip),
 }))}});
 const selected=await h.run();
 assert.equal(selected.estimatedPriorityTipRaw,'250000000000000000');
 assert.equal(selected.estimatedOpeningFeeRaw,'1250000000000000000');
 assert.equal(selected.estimatedTotalCostRaw,'1800000000000000000');
});
test('an observed market tip is reduced to the exact remaining total budget',async()=>{
 const h=fixture([{minimum:500000000000000000n}]);
 h.config.opening='offer';h.config.maximumTotalCostRaw='2000000000000000000';
 h.dependencies.estimateOpeningFee=async()=>1200000000000000000n;
 h.api.rpc.chain.getBlock=async()=>({block:{extrinsics:[{isSigned:true,method:{section:'computeChannel',method:'openChannelWithOffer'},tip:codec(400000000000000000n)}]}});
 const selected=await h.run();
 assert.equal(selected.estimatedPriorityTipRaw,'250000000000000000');
 assert.equal(selected.estimatedTotalCostRaw,'2000000000000000000');
});
