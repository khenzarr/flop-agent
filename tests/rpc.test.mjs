import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRpcRouter,submitSignedHttp,connectResilientReadApi} from '../src/protocol/rpc.mjs';
import {TESTNET_GENESIS} from '../src/protocol/constants.mjs';
const response=result=>new Response(JSON.stringify({jsonrpc:'2.0',id:1,result}));
test('read failures switch only to a genesis-verified endpoint and retain exact read parameters',async()=>{
 const calls=[];const r=createRpcRouter({endpoints:['https://a.example','https://b.example'],spacingMs:0,fetcher:async(url,o)=>{const q=JSON.parse(o.body);calls.push({url,...q});if(q.method==='chain_getBlockHash')return response(TESTNET_GENESIS);if(url==='https://a.example')return new Response('',{status:429,headers:{'retry-after':'60'}});return response('0x12');}});
 assert.equal(await r.send('state_getStorage',['exact-key','exact-hash']),'0x12');assert.deepEqual(calls.at(-1).params,['exact-key','exact-hash']);assert.equal(calls.filter(c=>c.method==='chain_getBlockHash').length,2);
});
test('a wrong network cannot answer reads or receive signed transactions',async()=>{
 let writes=0;const r=createRpcRouter({endpoints:['https://wrong.example'],spacingMs:0,fetcher:async(_u,o)=>{const q=JSON.parse(o.body);if(q.method==='author_submitExtrinsic')writes++;return response('0x'+'00'.repeat(32));}});
 await assert.rejects(r.send('author_submitExtrinsic',['0xsigned']),/NETWORK_IDENTITY_UNVERIFIED/);assert.equal(writes,0);
});
test('an ambiguous broadcast is never sent again to a fallback endpoint',async()=>{
 const writes=[];const r=createRpcRouter({endpoints:['https://a.example','https://b.example'],spacingMs:0,fetcher:async(url,o)=>{const q=JSON.parse(o.body);if(q.method==='chain_getBlockHash')return response(TESTNET_GENESIS);writes.push(url);throw Error('connection closed after accepting bytes');}});
 await assert.rejects(r.send('author_submitExtrinsic',['0xsigned']),/RPC_SUBMISSION_UNCONFIRMED/);assert.deepEqual(writes,['https://a.example']);
});
function pollFixture({lostSend=false,fail=false,include=true}={}){
 const hash=x=>({toHex:()=>x}),expected='0x'+'12'.repeat(32);let sends=0,clock=0;
 const api={rpc:{author:{submitExtrinsic:async()=>{sends++;if(lostSend)throw Error('response lost');return hash(expected);}},chain:{getFinalizedHead:async()=>hash('head'),getHeader:async()=>({number:102}),getBlockHash:async n=>hash('b'+n),getBlock:async h=>({block:{extrinsics:include&&h.toHex()==='b101'?[{hash:hash(expected)}]:[]}})}},at:async()=>({query:{system:{events:async()=>[{phase:{isApplyExtrinsic:true,asApplyExtrinsic:{toNumber:()=>0}},event:{section:'system',method:fail?'ExtrinsicFailed':'ExtrinsicSuccess'}}]}}})};
 return {api,tx:{hash:hash(expected),toHex:()=> '0xsigned'},pause:async ms=>{clock+=ms;},now:()=>clock,get sends(){return sends;}};
}
test('lost submission response is recovered from the exact finalized transaction without resending',async()=>{
 const h=pollFixture({lostSend:true});const r=await submitSignedHttp({...h,fromBlock:100n,eraDeath:164n});assert.equal(r.status.asFinalized.toHex(),'b101');assert.equal(h.sends,1);
});
test('failed finalized dispatch cannot become a successful session',async()=>{
 const h=pollFixture({fail:true});await assert.rejects(submitSignedHttp({...h,fromBlock:100n,eraDeath:164n}),/TRANSACTION_FINALIZED_FAILED/);assert.equal(h.sends,1);
});
test('an absent transaction is scanned through its full mortal window before being declared expired',async()=>{
 const h=pollFixture({include:false});await assert.rejects(submitSignedHttp({...h,fromBlock:100n,eraDeath:102n}),e=>e.code==='TRANSACTION_EXPIRED_UNINCLUDED'&&e.expiredUnincluded===true);assert.equal(h.sends,1);
});

test('reads use the first healthy replica and new submissions use official ingress',async()=>{
 const calls=[];
 const r=createRpcRouter({spacingMs:0,fetcher:async(url,o)=>{
  const q=JSON.parse(o.body);calls.push({url,method:q.method});
  return response(q.method==='chain_getBlockHash'?TESTNET_GENESIS:'0x12');
 }});
 await r.send('state_getStorage',['key']);
 await r.send('system_accountNextIndex',['payer']);
 await r.send('author_submitExtrinsic',['0xsigned']);
 assert.equal(calls.find(x=>x.method==='state_getStorage').url,'https://flop-testnet-rpc.publicnode.com');
 assert.equal(calls.find(x=>x.method==='system_accountNextIndex').url,'https://testnet.flop.network/');
 assert.deepEqual(calls.filter(x=>x.method==='author_submitExtrinsic').map(x=>x.url),['https://testnet.flop.network/']);
});
test('an explicit pool rejection is returned immediately without retrying a second endpoint',async()=>{
 const calls=[];
 const r=createRpcRouter({endpoints:['https://a.example','https://b.example'],spacingMs:0,fetcher:async(url,o)=>{
  const q=JSON.parse(o.body);calls.push({url,method:q.method});
  return q.method==='chain_getBlockHash'?response(TESTNET_GENESIS)
   :new Response(JSON.stringify({error:{code:1010,message:'Invalid Transaction',data:'Transaction has a bad signature'}}));
 }});
 await assert.rejects(r.send('author_submitExtrinsic',['0xsigned']),e=>e.code==='RPC_TRANSACTION_REJECTED'&&e.rpcReason==='BAD_SIGNATURE');
 assert.equal(calls.filter(x=>x.method==='author_submitExtrinsic').length,1);
});
test('a refused pool submission never scans the transaction mortality window',async()=>{
 const h=pollFixture();
 h.api.rpc.author.submitExtrinsic=async()=>{throw Object.assign(Error('RPC_TRANSACTION_REJECTED'),{code:'RPC_TRANSACTION_REJECTED'});};
 h.api.rpc.chain.getFinalizedHead=async()=>{throw Error('POLL_AFTER_DEFINITIVE_REJECTION');};
 await assert.rejects(submitSignedHttp({...h,fromBlock:100n,eraDeath:164n}),e=>e.code==='RPC_TRANSACTION_REJECTED');
});
test('accepted submission is recorded before watching finality',async()=>{
 const h=pollFixture(),accepted=[];
 await submitSignedHttp({...h,fromBlock:100n,eraDeath:164n,onAccepted:async value=>accepted.push(value)});
 assert.deepEqual(accepted,[{txHash:h.tx.hash.toHex(),status:'RPC_ACCEPTED'}]);
});
test('an ambiguous official submission cannot be replayed to the read replica',async()=>{
 const calls=[];
 const r=createRpcRouter({spacingMs:0,fetcher:async(url,o)=>{
  const q=JSON.parse(o.body);
  if(q.method==='chain_getBlockHash')return response(TESTNET_GENESIS);
  calls.push(url);throw Error('network lost response');
 }});
 await assert.rejects(r.send('author_submitExtrinsic',['0xsigned']),/RPC_SUBMISSION_UNCONFIRMED/);
 assert.deepEqual(calls,['https://testnet.flop.network/']);
});
