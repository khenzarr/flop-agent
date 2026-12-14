import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cryptoWaitReady,encodeAddress} from '@polkadot/util-crypto';
import {cleanupAction,cleanupMaySubmit,recoverPendingChannels,recoveryEraDeath,cleanupRefundProof} from '../src/recovery.mjs';
import {matchingChannelCall,inspectFinalized,submitForAccount} from '../src/protocol/wallet-sdk.mjs';
import {TESTNET_GENESIS} from '../src/protocol/constants.mjs';
await cryptoWaitReady();
const address=encodeAddress(new Uint8Array(32).fill(7),42),miner=encodeAddress(new Uint8Array(32).fill(8),42),hash='0x'+'11'.repeat(32),other='0x'+'22'.repeat(32);
const value=n=>({toString:()=>String(n)}),bytes=h=>({toHex:()=>h,toU8a:()=>Uint8Array.from(Buffer.from(h.slice(2),'hex'))});
const row={id:'11111111-1111-4111-8111-111111111111',paymentAddress:address,createdAt:'2026-12-01T00:00:00Z',status:'UNKNOWN',privateIntent:{genesisHash:TESTNET_GENESIS,channelId:hash,preparedBlock:'1',agent:address,miner,modelHash:hash,escrow:'1000'},journal:[{kind:'chain-submit'}]};
const channel={agent:value(address),miner:value(miner),modelHash:bytes(hash),escrow:value(1000),state:{type:'Open'},openedAt:value(100),sla:{maxDuration:value(20)}};
const action=(h,c=channel,r=row)=>cleanupAction({row:r,channel:c,height:h,ackWindow:10,address});
test('cleanup respects exact finalized SLA, owner, miner, identity and escrow',()=>{
 assert.equal(action(120),null);assert.equal(action(121),'timeout');
 for(const c of [{...channel,agent:value(miner)},{...channel,miner:value(address)},{...channel,modelHash:bytes(other)},{...channel,escrow:value(999)}])assert.equal(action(121,c),null);
 assert.equal(action(121,channel,{...row,privateIntent:{...row.privateIntent,genesisHash:other}}),null);
});
test('PendingAck expiry and forced-finality challenge windows are independent of Open SLA',()=>{
 const pending={...channel,state:{type:'PendingAck'}};assert.equal(action(110,pending),null);assert.equal(action(111,pending),'expireForceOpen');
 const settling={...channel,state:{type:'Settling',asSettling:{challengeEnd:value(999)}}};assert.equal(action(999,settling),null);assert.equal(action(1000,settling),'finalize');
 assert.equal(action(1000,{...channel,state:{type:'Closed'}}),null);
});
test('a lost cleanup response cannot authorize another broadcast before its mortal era expires',()=>{
 assert.equal(cleanupMaySubmit({state:'UNKNOWN',eraDeath:'164'},164),false);assert.equal(cleanupMaySubmit({state:'UNKNOWN',eraDeath:'164'},165),true);
 assert.equal(cleanupMaySubmit({state:'SUBMITTED'},999999),false);assert.equal(cleanupMaySubmit({state:'FINALIZED'},999999),false);
 assert.equal(cleanupMaySubmit({state:'REJECTED',nextAttemptAt:new Date(10000).toISOString()},999,9999),false);
});
const call=(method,id=hash)=>({section:'computeChannel',method,args:[id]});
test('batch reconciliation finds only one matching permitted channel call and never an unrelated or duplicate call',()=>{
 for(const method of ['batch','batchAll','forceBatch']){const inner=call('timeout');assert.equal(matchingChannelCall({section:'utility',method,args:[[call('timeout',other),inner]]},'timeout',hash),inner);}
 assert.equal(matchingChannelCall({section:'utility',method:'batchAll',args:[[call('timeout'),call('timeout')]]},'timeout',hash),null);
 assert.equal(matchingChannelCall({section:'proxy',method:'proxy',args:[[call('timeout')]]},'timeout',hash),null);
 assert.equal(matchingChannelCall(call('settle'),'timeout',hash),null);
});
test('a batch refund requires its exact finalized event and inner timeout call',async()=>{
 const event={section:'computeChannel',method:'TimedOutRefunded',data:[hash,value(1000)]},phase={isApplyExtrinsic:true,asApplyExtrinsic:{toNumber:()=>0}};
 const tx={method:{section:'utility',method:'batchAll',args:[[call('timeout')]]},hash:bytes(other)};
 const at={query:{computeChannel:{channels:async()=>({isSome:true,unwrap:()=>({...channel,state:{type:'Closed'}})})},system:{events:async()=>[{event,phase}]}}};
 const api={genesisHash:bytes(TESTNET_GENESIS),rpc:{chain:{getFinalizedHead:async()=>bytes(hash),getHeader:async()=>({number:value(2)}),getBlockHash:async()=>bytes(hash),getBlock:async()=>({block:{extrinsics:[tx]}})},state:{getRuntimeVersion:async()=>({specVersion:value(1014049),transactionVersion:value(2),specName:value('flop-testnet')})}},at:async()=>at};
 const result=await inspectFinalized({api,sdk:{assertSupportedSpecVersion(){}},intent:row.privateIntent});assert.equal(result.classification,'REFUNDED');assert.equal(result.refundedRaw,'1000');
 tx.method.args[0]=[call('timeout',other)];await assert.rejects(inspectFinalized({api,sdk:{assertSupportedSpecVersion(){}},intent:row.privateIntent}),/WALLET_SETTLEMENT_MISMATCH/);
});
test('history work and purchase submissions use the same nonce serialization queue',async()=>{
 let release;const order=[],gate=new Promise(r=>release=r),a=submitForAccount(address,async()=>{order.push('a');await gate;order.push('b');});
 await new Promise(r=>setImmediate(r));const b=submitForAccount(address,async()=>order.push('c'));await new Promise(r=>setImmediate(r));assert.deepEqual(order,['a']);release();await Promise.all([a,b]);assert.deepEqual(order,['a','b','c']);
});
test('cleanup batches expired channels once and records the submission before broadcasting',async()=>{
 const rows=[structuredClone(row),{...structuredClone(row),id:'22222222-2222-4222-8222-222222222222',privateIntent:{...row.privateIntent,channelId:other}}];
 const events=[],store={list:async()=>rows,update:async(id,f)=>{await f(rows.find(r=>r.id===id));}};
 let broadcasts=0,signs=0;const head=bytes(hash),tx={hash:bytes(other),method:{toHex:()=>hash},paymentInfo:async()=>({partialFee:value(2)}),signAsync:async()=>{signs++;}};
 const at={consts:{balances:{existentialDeposit:value(1)},computeChannel:{ackWindow:value(10)}},query:{system:{account:async()=>({data:{free:value(10000),frozen:value(0)}})},computeChannel:{channels:{multi:async ids=>ids.map(()=>({isSome:true,unwrap:()=>channel}))}}}};
 const api={genesisHash:bytes(TESTNET_GENESIS),at:async()=>at,consts:{},registry:{createType:()=>({death:()=>184})},tx:{computeChannel:{timeout:id=>call('timeout',id)},utility:{batchAll:calls=>{assert.equal(calls.length,2);return tx;}}},rpc:{chain:{getFinalizedHead:async()=>head,getHeader:async()=>({number:value(121)})},state:{getRuntimeVersion:async()=>({specVersion:value(1014049),transactionVersion:value(2),specName:value('flop-testnet')})},system:{accountNextIndex:async()=>value(1)}}};
 const adapter={connection:async()=>({api:{...api,disconnect:async()=>{}},sdk:{assertSupportedSpecVersion(){},assertFinalizedHeadFresh:async()=>{}}})};
 await recoverPendingChannels({store,adapter,wallet:{address},emit:e=>events.push(e),submit:async()=>{broadcasts++;assert.ok(rows.every(r=>r.recovery.state==='SUBMITTED'));throw Object.assign(Error('lost'),{code:'RPC_SUBMISSION_UNCONFIRMED'});}});
 assert.equal(signs,1);assert.equal(broadcasts,1);assert.ok(rows.every(r=>r.recovery.state==='UNKNOWN'));
 await recoverPendingChannels({store,adapter,wallet:{address},submit:async()=>{throw Error('MUST_NOT_REPLAY');}});assert.equal(signs,1);assert.equal(broadcasts,1);
});

test('forced finality requires the exact preceding Settling root and work amount',async()=>{
 const claim={channelId:hash,finalRoot:other,aggregateGn:'10'};
 const phase={isApplyExtrinsic:true,asApplyExtrinsic:{toNumber:()=>0}},event={section:'computeChannel',method:'Settled',data:[hash,value(8),value(1),value(10),{isTrue:false}]};
 const tx={isSigned:true,method:{section:'utility',method:'batchAll',args:[[call('finalize')]]},hash:bytes(other)};
 const priorChannel={...channel,state:{type:'Settling',asSettling:{finalRoot:other,claimedGn:value(10)}}};
 const closed={query:{computeChannel:{channels:async()=>({isSome:true,unwrap:()=>({...channel,state:{type:'Closed'}})})},system:{events:async()=>[{event,phase}]}}};
 const prior={query:{computeChannel:{channels:async()=>({isSome:true,unwrap:()=>priorChannel})}}};
 const api={genesisHash:bytes(TESTNET_GENESIS),rpc:{chain:{getFinalizedHead:async()=>bytes(hash),getHeader:async()=>({number:value(2)}),getBlockHash:async n=>bytes(n===1n?other:hash),getBlock:async()=>({block:{extrinsics:[tx]}})},state:{getRuntimeVersion:async()=>({specVersion:value(1014049),transactionVersion:value(2),specName:value('flop-testnet')})}},at:async h=>h.toHex()===other?prior:closed};
 const sdk={assertSupportedSpecVersion(){},decodeAddress:a=>Uint8Array.from(Buffer.from(a===address?'07'.repeat(32):'08'.repeat(32),'hex')),encodeAddress:b=>b[0]===7?address:miner};
 const intent={...row.privateIntent,preparedBlock:'2'};
 const result=await inspectFinalized({api,sdk,intent,claim});assert.equal(result.classification,'SETTLED');assert.equal(result.cooperative,false);assert.equal(result.minerPaidRaw,'8');
 claim.finalRoot=hash;await assert.rejects(inspectFinalized({api,sdk,intent,claim}),/WALLET_SETTLEMENT_MISMATCH/);
});


test('the real Polkadot ExtrinsicEra enum exposes death through its MortalEra value',async()=>{
 const {createRequire}=await import('node:module');const {TypeRegistry}=createRequire(import.meta.resolve('@polkadot/api'))('@polkadot/types');
 const registry=new TypeRegistry(),era=registry.createType('ExtrinsicEra',{current:1363201,period:64});
 assert.equal(typeof era.death,'undefined');assert.equal(recoveryEraDeath(era,1363201n),1363265n);
 assert.throws(()=>recoveryEraDeath({},1n),/RECOVERY_ERA_INVALID/);
});


test('each refund reuses its matching finalized batch receipt without inventing an unrelated outcome',()=>{
 const event={section:'computeChannel',method:'TimedOutRefunded',data:[hash,value(1000)]};
 const result={txHash:bytes(other),status:{asFinalized:bytes(other)},events:[{phase:{isApplyExtrinsic:true},event}]};
 const args={row,method:'timeout',result,txHash:other,block:'999'};
 assert.equal(cleanupRefundProof(args).refundedRaw,'1000');assert.equal(cleanupRefundProof(args).settlementVerification,'FINALIZED_EXACT');
 assert.throws(()=>cleanupRefundProof({...args,txHash:hash}),/RECOVERY_PROOF_MISMATCH/);
 assert.equal(cleanupRefundProof({...args,row:{...row,privateIntent:{...row.privateIntent,channelId:other}}}),null);
 assert.equal(cleanupRefundProof({...args,result:{...result,events:[...result.events,...result.events]}}),null);
 assert.equal(cleanupRefundProof({...args,method:'finalize'}),null);
});
