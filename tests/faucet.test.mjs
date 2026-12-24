import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {cryptoWaitReady,encodeAddress} from '@polkadot/util-crypto';
import {d10AgentClaimMessage,D10_FAUCET_GENESIS_HASH} from '@flop-labs/sdk';
import {AutoFaucet} from '../src/faucet.mjs';
await cryptoWaitReady();
const limits=()=>({network:'testnet',claimService:{genesisHash:D10_FAUCET_GENESIS_HASH,indexerReady:true},faucet:{status:'open',funded:true,agent:{grantFlop:1,refillFlop:10,rolling24HourCapFlop:10,cooldownSeconds:86400}},stale:false,signingHeld:false});
async function fixture(t){
 const root=await mkdtemp(resolve(tmpdir(),'flopagent-faucet-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const counts={fetch:0,claim:0,sign:0,balance:0};let clock=1796160000000,balance=0n;const events=[],requests=[];
 const wallet={address:encodeAddress(new Uint8Array(32).fill(17),42),isLocked:false,sign:async()=>{counts.sign++;return new Uint8Array(65).fill(7);}};
 const adapter={account:async()=>{counts.balance++;return {spendableRaw:balance.toString(),finalizedBlock:'100'};}};
 const options={root,now:()=>clock,emit:e=>events.push(e),fetcher:async()=>{counts.fetch++;return new Response(JSON.stringify(limits()));},claim:async(address,c)=>{
  counts.claim++;const before=await state();assert.equal(before.accounts[address].active.nonce,c.nonce);assert.equal(before.accounts[address].active.status,'PREPARED');
  const signature=await c.sign(new TextEncoder().encode(d10AgentClaimMessage(address,c.nonce)));
  const stored=(await state()).accounts[address].active;assert.equal(stored.signature,signature);assert.equal(stored.status,'SUBMITTING');
  requests.push({address,nonce:c.nonce,signature});return {success:false,outcome:'unknown'};
 }};
 const state=async()=>JSON.parse(await readFile(resolve(root,'.local','faucet-state.json'),'utf8'));
 return {root,wallet,adapter,options,counts,events,requests,state,setBalance:n=>{balance=BigInt(n);},advance:ms=>{clock+=ms;},clock:()=>clock};
}
test('sufficient balance bypasses all faucet reads and signatures',async t=>{
 const h=await fixture(t);h.setBalance(120n);const result=await new AutoFaucet(h.options).ensureFunds({wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'});
 assert.deepEqual(result,{ready:true});assert.deepEqual([h.counts.fetch,h.counts.claim,h.counts.sign],[0,0,0]);
});
test('new claim nonce and exact signature are durable before the funding request can proceed',async t=>{
 const h=await fixture(t);h.options.claim=async(address,c)=>{
  h.counts.claim++;const before=(await h.state()).accounts[address].active;assert.equal(before.status,'PREPARED');assert.equal(before.signature,null);
  const signature=await c.sign(new TextEncoder().encode(d10AgentClaimMessage(address,c.nonce)));const after=(await h.state()).accounts[address].active;
  assert.equal(after.signature,signature);assert.equal(after.status,'SUBMITTING');h.setBalance(100n);
  return {success:true,outcome:'accepted',transferStatus:'finalized',txHash:'0x'+'22'.repeat(32)};
 };
 const result=await new AutoFaucet(h.options).ensureFunds({wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'});
 assert.equal(result.ready,true);assert.equal(h.counts.sign,1);assert.equal(h.counts.balance,2);
});
test('accepted response without available funds never becomes ready or triggers a second claim during cooldown',async t=>{
 const h=await fixture(t);h.options.claim=async(a,c)=>{h.counts.claim++;await c.sign(new TextEncoder().encode(d10AgentClaimMessage(a,c.nonce)));return {success:true,outcome:'accepted',transferStatus:'finalized',txHash:'0x'+'22'.repeat(32)};};
 const faucet=new AutoFaucet(h.options),args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'};
 const first=await faucet.ensureFunds(args);assert.equal(first.ready,false);assert.equal(first.reason,'FAUCET_FUNDS_BELOW_REQUIRED');
 h.advance(301000);const again=await new AutoFaucet(h.options).ensureFunds(args);assert.equal(again.ready,false);assert.equal(h.counts.claim,1);assert.equal(h.counts.fetch,2);
});
test('unknown outcome reconciles the same nonce and signature after restart without signing again',async t=>{
 const h=await fixture(t),args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'};
 await new AutoFaucet(h.options).ensureFunds(args);const first=h.requests[0];assert.equal(h.counts.sign,1);h.advance(301000);
 h.options.claim=async(a,c)=>{h.counts.claim++;const signature=await c.sign(new TextEncoder().encode(d10AgentClaimMessage(a,c.nonce)));h.requests.push({address:a,nonce:c.nonce,signature});h.setBalance(100n);return {success:true,outcome:'accepted',transferStatus:'finalized',txHash:'0x'+'33'.repeat(32)};};
 assert.equal((await new AutoFaucet(h.options).ensureFunds(args)).ready,true);
 assert.deepEqual(h.requests[1],first);assert.equal(h.counts.sign,1);
 assert.ok(!JSON.stringify(h.events).includes(first.signature));
});
test('pending accepted transfer is checked again with the exact claim, without waiting out a new-grant day',async t=>{
 const h=await fixture(t);h.options.claim=async(a,c)=>{h.counts.claim++;await c.sign(new TextEncoder().encode(d10AgentClaimMessage(a,c.nonce)));return {success:true,outcome:'accepted',transferStatus:'included',txHash:'0x'+'22'.repeat(32)};};
 const args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'};await new AutoFaucet(h.options).ensureFunds(args);
 const first=(await h.state()).accounts[h.wallet.address].active;h.advance(301000);
 await new AutoFaucet(h.options).ensureFunds(args);const second=(await h.state()).accounts[h.wallet.address].active;
 assert.equal(second.nonce,first.nonce);assert.equal(h.counts.claim,2);assert.equal(h.counts.sign,1);
});
test('server nextEligibleAt and Retry-After survive process restart',async t=>{
 const h=await fixture(t),next=new Date(h.clock()+7200000).toISOString();
 h.options.claim=async(a,c)=>{h.counts.claim++;await c.sign(new TextEncoder().encode(d10AgentClaimMessage(a,c.nonce)));return {outcome:'refused',reason:'agent_daily_cap',status:429,retryAfterSeconds:4000,nextEligibleAt:next};};
 const args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'},first=await new AutoFaucet(h.options).ensureFunds(args);
 assert.equal(first.nextCheckAt,next);h.advance(600000);await new AutoFaucet(h.options).ensureFunds(args);
 assert.equal(h.counts.claim,1);assert.equal(h.counts.fetch,1);
});
test('limits HTTP 429 honors Retry-After without signing or repeated reads',async t=>{
 const h=await fixture(t);h.options.fetcher=async()=>{h.counts.fetch++;return new Response('',{status:429,headers:{'retry-after':'3600'}});};
 const args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'};const first=await new AutoFaucet(h.options).ensureFunds(args);
 assert.equal(first.reason,'FAUCET_RATE_LIMITED');h.advance(600000);await new AutoFaucet(h.options).ensureFunds(args);
 assert.equal(h.counts.fetch,1);assert.equal(h.counts.claim+h.counts.sign,0);
});
test('wrong network, stale identity and unavailable faucet stop before signing',async t=>{
 for(const change of [{network:'devnet'},{stale:true},{signingHeld:true},{claimService:{genesisHash:'0x'+'00'.repeat(32)}}]){
  const h=await fixture(t);h.options.fetcher=async()=>new Response(JSON.stringify({...limits(),...change}));
  const result=await new AutoFaucet(h.options).ensureFunds({wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'});
  assert.equal(result.ready,false);assert.equal(h.counts.claim+h.counts.sign,0);
 }
});
test('aborted operation never signs and corrupted durable state is not silently reset',async t=>{
 const h=await fixture(t),controller=new AbortController();controller.abort();
 assert.equal((await new AutoFaucet(h.options).ensureFunds({wallet:h.wallet,adapter:h.adapter,requiredRaw:'100',signal:controller.signal})).reason,'AGENT_STOPPED');
 assert.equal(h.counts.balance+h.counts.fetch+h.counts.claim+h.counts.sign,0);
 await mkdir(resolve(h.root,'.local'),{recursive:true});await writeFile(resolve(h.root,'.local/faucet-state.json'),'not json');
 await assert.rejects(new AutoFaucet(h.options).ensureFunds({wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'}),/FAUCET_STATE_INVALID/);
 assert.equal(h.counts.claim,0);
});
test('independent wallet addresses never reuse another account nonce or signature',async t=>{
 const h=await fixture(t),faucet=new AutoFaucet(h.options);await faucet.ensureFunds({wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'});
 const other={...h.wallet,address:encodeAddress(new Uint8Array(32).fill(18),42)};
 await faucet.ensureFunds({wallet:other,adapter:h.adapter,requiredRaw:'100'});
 const state=await h.state();assert.equal(Object.keys(state.accounts).length,2);assert.equal(h.counts.sign,2);assert.notEqual(h.requests[0].address,h.requests[1].address);
});
test('concurrent checks share one pending request and disabled mode cannot claim',async t=>{
 const h=await fixture(t),args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'};
 await Promise.all([new AutoFaucet(h.options).ensureFunds(args),new AutoFaucet(h.options).ensureFunds(args)]);
 assert.equal(h.counts.claim,1);assert.equal(h.counts.sign,1);
 const disabled=await new AutoFaucet({...h.options,config:{enabled:false}}).ensureFunds(args);assert.equal(disabled.reason,'FAUCET_DISABLED');assert.equal(h.counts.claim,1);
});
test('a definitive refusal may use a strictly newer nonce only after the retry window',async t=>{
 const h=await fixture(t);h.options.claim=async(a,c)=>{h.counts.claim++;await c.sign(new TextEncoder().encode(d10AgentClaimMessage(a,c.nonce)));return {outcome:'refused',reason:'transfer_failed',status:503};};
 const args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'};await new AutoFaucet(h.options).ensureFunds(args);const previous=(await h.state()).accounts[h.wallet.address].active.nonce;
 h.advance(301000);await new AutoFaucet(h.options).ensureFunds(args);assert.ok(BigInt((await h.state()).accounts[h.wallet.address].active.nonce)>BigInt(previous));
});

test('unexpected faucet signing payload is refused before the wallet key is used',async t=>{
 const h=await fixture(t);h.options.claim=async(_a,c)=>{await c.sign(new TextEncoder().encode('UNRELATED SIGNING REQUEST'));throw Error('must not proceed');};
 const result=await new AutoFaucet(h.options).ensureFunds({wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'});
 assert.equal(result.ready,false);assert.equal(h.counts.sign,0);
 assert.equal((await h.state()).accounts[h.wallet.address].active.signature,null);
});
test('a stop received during faucet chain preparation prevents its signature callback',async t=>{
 const h=await fixture(t),controller=new AbortController();
 h.options.claim=async(a,c)=>{controller.abort();await c.sign(new TextEncoder().encode(d10AgentClaimMessage(a,c.nonce)));throw Error('must not proceed');};
 const result=await new AutoFaucet(h.options).ensureFunds({wallet:h.wallet,adapter:h.adapter,requiredRaw:'100',signal:controller.signal});
 assert.equal(result.reason,'AGENT_STOPPED');assert.equal(h.counts.sign,0);
});

test('partial durable state corruption never discards the old nonce or makes another request',async t=>{
 const changes=[
  account=>{account.active.status='garbled';},
  account=>{account.nextCheckAt='not-a-time';},
  account=>{account.active.nonce=(BigInt(account.lastNonce)+1n).toString();},
  account=>{account.active.signature='0x'+'a'.repeat(129);},
  account=>{account.lastNonce='01';},
  account=>{account.active.createdAt='yesterday';},
 ];
 for(const change of changes){
  const h=await fixture(t),args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'};
  await new AutoFaucet(h.options).ensureFunds(args);const state=await h.state();change(state.accounts[h.wallet.address]);
  const text=JSON.stringify(state);await writeFile(resolve(h.root,'.local/faucet-state.json'),text);h.advance(301000);
  await assert.rejects(new AutoFaucet(h.options).ensureFunds(args),/FAUCET_STATE_INVALID/);
  assert.equal(h.counts.claim,1);assert.equal(h.counts.sign,1);
  assert.equal(await readFile(resolve(h.root,'.local/faucet-state.json'),'utf8'),text);
 }
});
test('real SDK claim persists exact signature before its mocked POST, then reads finalized available balance',async t=>{
 const h=await fixture(t);delete h.options.claim;const calls=[];h.options.fetcher=(url,request)=>url.endsWith('/limits')?Promise.resolve(new Response(JSON.stringify(limits()))):globalThis.fetch(url,request);
 t.mock.method(globalThis,'fetch',async(url,request={})=>{
  calls.push({url,method:request.method??'GET'});
  if(url==='https://faucet.flop.network/chain')return new Response(JSON.stringify({network:'testnet',genesisHash:D10_FAUCET_GENESIS_HASH}));
  assert.equal(url,'https://faucet.flop.network/v1/testnet/agent-claims');assert.equal(request.method,'POST');
  const body=JSON.parse(request.body),active=(await h.state()).accounts[h.wallet.address].active;
  assert.equal(body.address,h.wallet.address);assert.equal(body.nonce,active.nonce);assert.equal(body.signature,active.signature);assert.equal(active.status,'SUBMITTING');
  h.setBalance(100n);
  return new Response(JSON.stringify({success:true,amount:10,txHash:'0x'+'44'.repeat(32),status:'finalized'}));
 });
 const result=await new AutoFaucet(h.options).ensureFunds({wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'});
 assert.equal(result.ready,true);assert.equal(h.counts.sign,1);assert.equal(h.counts.balance,2);
 assert.deepEqual(calls.map(c=>c.method),['GET','POST']);
});

test('human or operator action pauses for a full server cooldown and remains visible after restart',async t=>{
 for(const action of ['fix_request','report_to_operator']){
  const h=await fixture(t);h.options.claim=async(a,c)=>{h.counts.claim++;await c.sign(new TextEncoder().encode(d10AgentClaimMessage(a,c.nonce)));return {outcome:'refused',reason:action==='fix_request'?'chat_starter_required':'account_review',action,status:403};};
  const args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'};
  const first=await new AutoFaucet(h.options).ensureFunds(args);
  assert.equal(first.requiresAttention,true);assert.equal(first.action,action);assert.equal(Date.parse(first.nextCheckAt)-h.clock(),86400000);
  assert.equal(first.serverReason,action==='fix_request'?'chat_starter_required':'account_review');
  h.advance(600000);const later=await new AutoFaucet(h.options).ensureFunds(args);
  assert.equal(later.requiresAttention,true);assert.equal(later.action,action);assert.equal(h.counts.claim,1);assert.equal(h.counts.fetch,1);
  h.setBalance(100n);assert.equal((await new AutoFaucet(h.options).ensureFunds(args)).ready,true);assert.equal(h.counts.claim,1);
 }
});

test('faucet server status remains visible without exposing the claim signature',async t=>{
 const h=await fixture(t);h.options.claim=async(a,c)=>{await c.sign(new TextEncoder().encode(d10AgentClaimMessage(a,c.nonce)));return {outcome:'refused',reason:'faucet_busy',status:503,retryAfterSeconds:3600};};
 const result=await new AutoFaucet(h.options).ensureFunds({wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'});
 assert.equal(result.httpStatus,503);assert.equal(h.events.at(-1).httpStatus,503);
 assert.equal((await h.state()).accounts[h.wallet.address].active.lastResult.reason,'faucet_busy');
 assert.equal(JSON.stringify(h.events).includes('signature'),false);
});


test('unsupported runtime stays visible and never signs a faucet claim',async t=>{
 const h=await fixture(t);h.adapter.account=async()=>{throw Object.assign(Error('private provider details'),{code:'WALLET_RUNTIME_UNSUPPORTED'});};
 const result=await new AutoFaucet(h.options).ensureFunds({wallet:h.wallet,adapter:h.adapter,requiredRaw:'1'});
 assert.equal(result.reason,'FAUCET_BALANCE_UNAVAILABLE');assert.equal(result.causeCode,'WALLET_RUNTIME_UNSUPPORTED');
 assert.equal(h.counts.claim,0);assert.equal(h.counts.sign,0);assert.ok(!JSON.stringify(result).includes('private provider'));
});

test('provider diagnostics are not exposed by balance failure reporting',async t=>{
 const h=await fixture(t);h.adapter.account=async()=>{throw Error('private provider token');};
 const result=await new AutoFaucet(h.options).ensureFunds({wallet:h.wallet,adapter:h.adapter,requiredRaw:'1'});
 assert.deepEqual(result,{ready:false,reason:'FAUCET_BALANCE_UNAVAILABLE'});
});

test('eligible background faucet checks continue with spendable wallet funds while cooldown still prevents a second claim',async t=>{
 const h=await fixture(t);h.setBalance(1000n);
 h.options.claim=async(a,c)=>{h.counts.claim++;await c.sign(new TextEncoder().encode(d10AgentClaimMessage(a,c.nonce)));return {success:true,outcome:'accepted',transferStatus:'finalized',txHash:'0x'+'44'.repeat(32)};};
 const faucet=new AutoFaucet(h.options),args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'0',claimWhenEligible:true};
 assert.equal((await faucet.ensureFunds(args)).outcome,'accepted');assert.equal(h.counts.claim,1);
 h.advance(301000);await faucet.ensureFunds(args);assert.equal(h.counts.claim,1);
 h.advance(86400000);await faucet.ensureFunds(args);assert.equal(h.counts.claim,2);
});

test('background faucet claim persists accepted funding even if the public balance RPC is unavailable',async t=>{
 const h=await fixture(t);h.adapter.account=async()=>{throw Error('RPC_RATE_LIMITED');};
 h.options.claim=async(a,c)=>{h.counts.claim++;await c.sign(new TextEncoder().encode(d10AgentClaimMessage(a,c.nonce)));return {success:true,outcome:'accepted',transferStatus:'finalized',txHash:'0x'+'66'.repeat(32)};};
 const result=await new AutoFaucet(h.options).ensureFunds({wallet:h.wallet,adapter:h.adapter,requiredRaw:'0',claimWhenEligible:true});
 assert.equal(h.counts.claim,1);assert.equal(result.reason,'FAUCET_BALANCE_UNAVAILABLE');assert.equal((await h.state()).accounts[h.wallet.address].active.status,'ACCEPTED_FINALIZED');
});

test('spend-based rollover rechecks eligibility without imposing a fresh 24 hour local delay',async t=>{
 const h=await fixture(t);h.options.fetcher=async()=>new Response(JSON.stringify({...limits(),faucet:{...limits().faucet,agent:{...limits().faucet.agent,rolloverRequiresSpend:true,refillSpendMultiplier:2}}}));
 h.options.claim=async(a,c)=>{h.counts.claim++;await c.sign(new TextEncoder().encode(d10AgentClaimMessage(a,c.nonce)));return {success:true,outcome:'accepted',transferStatus:'finalized',txHash:'0x'+'44'.repeat(32)};};
 const args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'0',claimWhenEligible:true};await new AutoFaucet(h.options).ensureFunds(args);h.advance(301000);await new AutoFaucet(h.options).ensureFunds(args);assert.equal(h.counts.claim,2);
});
test('pending receipt is reconciled during a signing hold and exhausted grant cap without another signature or POST',async t=>{
 const h=await fixture(t);delete h.options.claim;let posts=0,polls=0;
 h.options.fetcher=async(url,req={})=>{
  if(url.endsWith('/limits')){
   const policy=limits();
   if(posts){policy.signingHeld=true;policy.faucet.dailyCap={remainingFlop:'0'};}
   return new Response(JSON.stringify(policy));
  }
  if(url.endsWith('/chain'))return new Response(JSON.stringify({network:'testnet',genesisHash:D10_FAUCET_GENESIS_HASH,asyncClaims:true}));
  if(url.endsWith('/status')){polls++;assert.equal(req.headers.Authorization,'Bearer fixture-private-receipt');assert.ok(!url.includes('fixture-private-receipt'));h.setBalance(100n);return new Response(JSON.stringify({success:true,status:'finalized',amount:10,txHash:'0x'+'44'.repeat(32)}));}
  posts++;assert.equal(JSON.parse(req.body).async,true);return new Response(JSON.stringify({status:'pending',receipt:'fixture-private-receipt'}),{status:202,headers:{'Retry-After':'30'}});
 };
 const args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'};await new AutoFaucet(h.options).ensureFunds(args);assert.equal((await h.state()).accounts[h.wallet.address].active.receipt,'fixture-private-receipt');h.advance(301000);const result=await new AutoFaucet(h.options).ensureFunds(args);assert.equal(result.ready,true);assert.equal(posts,1);assert.equal(polls,1);assert.equal(h.counts.sign,1);assert.ok(!JSON.stringify(h.events).includes('fixture-private-receipt'));
});

test('a definitive unpaid faucet busy reply releases a previously unknown nonce after server backoff',async t=>{
 const h=await fixture(t),args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'};
 await new AutoFaucet(h.options).ensureFunds(args);const first=(await h.state()).accounts[h.wallet.address].active.nonce;
 h.advance(301000);h.options.claim=async(a,c)=>{await c.sign(new TextEncoder().encode(d10AgentClaimMessage(a,c.nonce)));return {outcome:'refused',reason:'faucet_busy',status:503,retryAfterSeconds:600};};
 await new AutoFaucet(h.options).ensureFunds(args);assert.equal((await h.state()).accounts[h.wallet.address].active.status,'REFUSED');
 h.advance(601000);await new AutoFaucet(h.options).ensureFunds(args);assert.ok(BigInt((await h.state()).accounts[h.wallet.address].active.nonce)>BigInt(first));
});
test('edge queue busy retains the exact unknown nonce and signature through restart',async t=>{
 const h=await fixture(t),args={wallet:h.wallet,adapter:h.adapter,requiredRaw:'100'};
 await new AutoFaucet(h.options).ensureFunds(args);const first=(await h.state()).accounts[h.wallet.address].active;
 h.advance(301000);h.options.claim=async(a,c)=>{await c.sign(new TextEncoder().encode(d10AgentClaimMessage(a,c.nonce)));return {outcome:'refused',reason:'faucet_busy',queue:'busy',status:503,retryAfterSeconds:600};};
 await new AutoFaucet(h.options).ensureFunds(args);const held=(await h.state()).accounts[h.wallet.address].active;assert.equal(held.status,'UNKNOWN');assert.equal(held.nonce,first.nonce);assert.equal(held.signature,first.signature);assert.equal(held.lastResult.queue,'busy');
 h.advance(601000);await new AutoFaucet(h.options).ensureFunds(args);assert.equal((await h.state()).accounts[h.wallet.address].active.nonce,first.nonce);assert.equal(h.counts.sign,1);
});