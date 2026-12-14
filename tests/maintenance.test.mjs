import {test} from 'node:test';
import assert from 'node:assert/strict';
import {findClosedBlock} from '../src/protocol/wallet-sdk.mjs';
import {pendingMiners,pacingDelayMs,savePacing,readPacing,reconcilePending,startMaintenance} from '../src/maintenance.mjs';
import {Store} from '../src/store.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
async function fixture(t){const root=await mkdtemp(resolve(tmpdir(),'flop-continuous-'));t.after(()=>rm(root,{recursive:true,force:true}));return {root,store:new Store(root)};}
const id='11111111-1111-4111-8111-111111111111';
const record={id,paymentAddress:'payer',createdAt:'2026-12-08T01:00:00.000Z',status:'UNKNOWN',candidate:{miner:'miner',escrowRaw:'550000000000000000'},task:{id:'t',kind:'arithmetic',expected:'3'},privateIntent:{channelId:'0x'+'11'.repeat(32),preparedBlock:'100'},journal:[{kind:'chain-submit'}],output:'3',privateClaim:{fixture:true}};
test('closed transition is found logarithmically without treating Closed as settlement evidence',async()=>{
 let reads=0;const state=h=>({isSome:h>=120n,unwrap:()=>({state:{type:h>=777777n?'Closed':'Open'}})});
 const api={rpc:{chain:{getFinalizedHead:async()=>1000000n,getHeader:async()=>({number:1000000n}),getBlockHash:async h=>h}},at:async h=>({query:{computeChannel:{channels:async()=>{reads++;return state(h);}}}})};
 assert.equal(await findClosedBlock({api,intent:record.privateIntent}),'777777');assert.ok(reads<=22);
});
test('an Open channel cannot invent a terminal event or start a historical scan',async()=>{
 const api={rpc:{chain:{getFinalizedHead:async()=>1000n,getHeader:async()=>({number:1000n})}},at:async()=>({query:{computeChannel:{channels:async()=>({isSome:true,unwrap:()=>({state:{type:'Open'}})})}}})};
 assert.equal(await findClosedBlock({api,intent:record.privateIntent}),undefined);
});
test('reconciliation updates exact settlement only and keeps an unrelated unresolved record intact',async t=>{
 const {store}=await fixture(t);await store.write(record);await store.write({...record,id:'22222222-2222-4222-8222-222222222222',paymentAddress:'other'});
 let calls=0;await reconcilePending({store,address:'payer',adapter:{reconcile:async()=>{calls++;return {kind:'UNKNOWN',settlementVerification:'NOT_VERIFIED',channelState:'Closed'};}}});
 assert.equal((await store.read(id)).status,'UNKNOWN');
 await reconcilePending({store,address:'payer',now:()=>Date.now()+86400000,adapter:{reconcile:async()=>{calls++;return {kind:'SETTLED',settlementVerification:'FINALIZED_EXACT',txHash:'fixture'};}}});
 assert.equal((await store.read(id)).status,'COMPLETE');assert.equal((await store.read('22222222-2222-4222-8222-222222222222')).status,'UNKNOWN');assert.equal(calls,2);
});
test('unresolved miner is held individually without replaying its queued task or blocking all miners',()=>{
 assert.deepEqual(pendingMiners([record,{...record,status:'REFUNDED'},{...record,paymentAddress:'other'}],'payer'),['miner']);
});
test('faucet cadence budgets actual escrow plus estimated fee across the refill period and survives restart',async t=>{
 const {root}=await fixture(t);const r={...record,openingFeeEstimateRaw:'10000000000000000'};
 const s=await savePacing({root,row:r,now:0,policy:{refillRaw:'10000000000000000000',cooldownSeconds:86400}});
 assert.equal(pacingDelayMs('560000000000000000'),4838400);assert.deepEqual(await readPacing(root),s);assert.equal(s.nextPurchaseAt,new Date(4838400).toISOString());
 assert.equal(await savePacing({root,row:{...r,journal:[]}}),null);
});
test('a slow payment observation does not stop faucet eligibility checks in the same locked runner',async t=>{
 const {store}=await fixture(t);await store.write(record);let release;const held=new Promise(r=>release=r);let claims=0,observations=0;
 const abort=new AbortController();const monitor=startMaintenance({store,adapter:{reconcile:async()=>{observations++;await held;return {kind:'UNKNOWN',settlementVerification:'NOT_VERIFIED'};}},funding:{ensureFunds:async o=>{assert.equal(o.claimWhenEligible,true);claims++;return {ready:true};}},fundingAdapter:{},wallet:{address:'payer'},signal:abort.signal,intervalSeconds:300});
 for(let i=0;i<20&&observations===0;i++)await new Promise(r=>setTimeout(r,5));assert.equal(claims,1);assert.equal(observations,1);abort.abort();release();await monitor.stop();
});

import {mergeRecentDirectory} from '../src/discovery.mjs';
test('live directory entries only nominate known model identities and cannot substitute signed prices',()=>{
 const seed={data:[{model_slug:'fixture',endpoint:'https://seed.example',offer:{miner:'seed',modelHash:'known',precision:2}}]};
 const merged=mergeRecentDirectory(seed,{miners:[{address:'recent',endpoint:'https://recent.example',models:['fixture','unknown'],settled1h:12,successRate24h:0.95},{address:'bad',endpoint:'https://bad.example',models:['fixture'],settled1h:1,successRate24h:0.2}]});
 assert.equal(merged.data.length,2);assert.equal(merged.data[0].offer.modelHash,'known');assert.equal(merged.data[0].offer.miner,'recent');assert.equal(merged.data[0].offer.minEscrow,undefined);assert.equal(seed.data.length,1);
});

test('a finalized expired channel releases only its miner for distinct new work while preserving the unresolved record',()=>{
 const r={...record,observation:{channelId:record.privateIntent.channelId,channelState:'Open',finalizedBlock:'201',channelDeadlineBlock:'200'}};
 assert.deepEqual(pendingMiners([r],'payer'),[]);assert.equal(r.status,'UNKNOWN');assert.ok(r.privateClaim);
 assert.deepEqual(pendingMiners([{...r,observation:{...r.observation,finalizedBlock:'200'}}],'payer'),['miner']);
 assert.deepEqual(pendingMiners([{...r,observation:{...r.observation,channelId:'other'}}],'payer'),['miner']);
 assert.deepEqual(pendingMiners([{...r,observation:{channelState:'MISSING'}}],'payer'),['miner']);
});
import {directoryFromHistory} from '../src/discovery.mjs';
test('a directory outage retains historical finalized serving candidates without trusting old offers or prices',()=>{
 const c={miner:'m',model:'qwen/test',modelHash:'hash',precision:2,endpoint:'https://miner.example',escrowRaw:'999',offerSignature:'old'};
 const rows=directoryFromHistory({data:[]},[{createdAt:'2026-12-10',status:'COMPLETE',settlementVerification:'FINALIZED_EXACT',candidate:c},{status:'UNKNOWN',candidate:{...c,miner:'unconfirmed'}}]).data;
 assert.equal(rows.length,1);assert.deepEqual(rows[0],{model_slug:c.model,endpoint:c.endpoint,offer:{miner:c.miner,modelHash:c.modelHash,precision:2}});
});

test('a proven expired superseded missing-channel submission releases routing without changing its payment classification',()=>{
 const r={...record,observation:{channelId:record.privateIntent.channelId,channelState:'MISSING',originalSubmissionCannotLand:true}};assert.deepEqual(pendingMiners([r],'payer'),[]);assert.equal(r.status,'UNKNOWN');
});

test('foreground payment monitoring leaves old history to its separate slower cadence',async t=>{
 const {store}=await fixture(t);await store.write(record);const fresh={...record,id:'33333333-3333-4333-8333-333333333333',status:'VERIFIED_PAYMENT_PENDING'};await store.write(fresh);const seen=[];
 await reconcilePending({store,address:'payer',includeHistory:false,adapter:{reconcile:async o=>{seen.push(o.intent);return {kind:'UNKNOWN',settlementVerification:'NOT_VERIFIED'};}}});
 assert.equal(seen.length,1);assert.equal((await store.read(record.id)).lastReconciledAt,undefined);assert.ok((await store.read(fresh.id)).lastReconciledAt);
});
import {recentUnavailableMiners} from '../src/maintenance.mjs';
test('recent unavailable miner backoff expires and never blocks successful or unrelated work',()=>{
 const now=Date.now(),failed={...record,status:'FAILED_NO_SEND',finishedAt:new Date(now-1000).toISOString()};assert.deepEqual(recentUnavailableMiners([failed],'payer',now),['miner']);assert.deepEqual(recentUnavailableMiners([failed],'payer',now+120000),[]);assert.deepEqual(recentUnavailableMiners([{...failed,status:'COMPLETE'}],'payer',now),[]);assert.deepEqual(recentUnavailableMiners([failed],'other',now),[]);
});

test('recent ambiguous funded jobs are checked promptly while old unresolved history stays deferred',async t=>{
 const {store}=await fixture(t);await store.write(record);const fresh={...record,id:'44444444-4444-4444-8444-444444444444',createdAt:new Date().toISOString()};await store.write(fresh);let calls=0;
 await reconcilePending({store,address:'payer',includeHistory:false,adapter:{reconcile:async()=>{calls++;return {kind:'UNKNOWN',settlementVerification:'NOT_VERIFIED'};}}});
 assert.equal(calls,1);assert.ok((await store.read(fresh.id)).lastReconciledAt);assert.equal((await store.read(record.id)).lastReconciledAt,undefined);
});