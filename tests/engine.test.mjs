import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {Store,quarantineInterrupted} from '../src/store.mjs';
import {executeRecorded} from '../src/engine.mjs';
import {markupMinimum,normalizeDirectory} from '../src/discovery.mjs';
import {randomTask,assessOutput,TASK_POOL_SIZE} from '../src/tasks.mjs';
const candidate={escrowRaw:'110',model:'fixture'},task={id:'task1',kind:'arithmetic',prompt:'Calculate 1+2',expected:'3'};
async function fixture(t){const root=await mkdtemp(resolve(tmpdir(),'flopagent-test-'));t.after(()=>rm(root,{recursive:true,force:true}));return new Store(root);}
test('110 percent uses integer ceiling without lossy amounts',()=>{assert.equal(markupMinimum('1'),2n);assert.equal(markupMinimum('3000000000000000000'),3300000000000000000n);});
test('results require exact payment proof; task correctness remains independent',async t=>{
 const store=await fixture(t);const r=await executeRecorded({store,candidate,task,session:async hooks=>{await hooks.saveIntent({sessionSeed:'fixture-private'});await hooks.beforeWrite('chain-submit');await hooks.saveVerified({verified:true},{claim:'fixture'},'incorrect');return {reply:'incorrect',settlementVerification:'FINALIZED_EXACT',observation:{kind:'SETTLED'}};}});
 assert.equal(r.status,'COMPLETE');assert.equal(r.assessment.correct,false);assert.equal(r.privateIntent.sessionSeed,'fixture-private');
});
test('failure after journaled funding is UNKNOWN and a later independent job never resubmits it',async t=>{
 const store=await fixture(t);let calls=0;const run=()=>executeRecorded({store,candidate,task,session:async hooks=>{calls++;await hooks.beforeWrite('chain-submit');throw Error('PRIVATE_CAUSE');}});
 const first=await run(),second=await run();assert.equal(calls,2);assert.notEqual(first.id,second.id);assert.equal(first.status,'UNKNOWN');assert.deepEqual(await store.read(first.id),first);assert.equal(second.status,'UNKNOWN');
});
test('pre-send failure and interrupted unsigned preparation never become paid outcomes',async t=>{
 const store=await fixture(t);const r=await executeRecorded({store,candidate,task,session:async()=>{throw Error('BAD_KEY /PRIVATE');}});assert.equal(r.status,'FAILED_NO_SEND');assert.equal(r.errorCode,'SESSION_UNCONFIRMED');
 await store.update(r.id,x=>{x.status='PREPARING';});await quarantineInterrupted(store);assert.equal((await store.read(r.id)).status,'FAILED_NO_SEND');
});
test('crash after broadcast retains UNKNOWN without recovery writes',async t=>{
 const store=await fixture(t);const r=await executeRecorded({store,candidate,task,session:async hooks=>{await hooks.beforeWrite('chain-submit');throw Error('NETWORK_FAILURE');}});await store.update(r.id,x=>{x.status='RUNNING';});await quarantineInterrupted(store);const recovered=await store.read(r.id);assert.equal(recovered.status,'UNKNOWN');assert.equal(recovered.journal.length,1);
});
test('single wallet runner lock excludes a second process instance',async t=>{const store=await fixture(t);const release=await store.acquire();await assert.rejects(new Store(resolve(store.root,'..')).acquire(),/AGENT_ALREADY_RUNNING/);await release();});
test('concurrent durable callbacks do not lose verified output or journal entries',async t=>{
 const store=await fixture(t);const r=await executeRecorded({store,candidate,task,session:async hooks=>{await Promise.all([hooks.beforeWrite('chain-submit'),hooks.saveVerified({ok:true},{sig:'fixture'},'3')]);return {reply:'3',settlementVerification:'FINALIZED_EXACT'};}});assert.equal(r.journal.length,1);assert.equal(r.privateReceipt.ok,true);assert.equal(r.output,'3');
});
test('all 106 kinds are drawn before a repeat, with a fresh dataset in the next round',()=>{
 assert.equal(TASK_POOL_SIZE,106);
 const round=()=>Array.from({length:TASK_POOL_SIZE},()=>randomTask());
 const first=round(), second=round();
 const firstByKind=new Map(first.map(task=>[task.kind,task]));
 assert.equal(firstByKind.size,TASK_POOL_SIZE);
 assert.deepEqual(new Set(second.map(task=>task.kind)),new Set(firstByKind.keys()));
 assert.notEqual(first.at(-1).kind,second[0].kind);
 for(const task of second){
  assert.notEqual(task.prompt,firstByKind.get(task.kind).prompt);
  assert.notEqual(task.id,firstByKind.get(task.kind).id);
 }
 for(const task of first){
  assert.equal(task.workloadVersion,4);
  assert.ok(Buffer.byteLength(task.prompt)>=28*1024);
  assert.ok(Buffer.byteLength(task.prompt)+512+task.maxTokens<=32768);
  assert.equal(task.maxTokens,1000);
  assert.ok(task.prompt.endsWith('/no_think'));
  assert.equal(assessOutput(task,JSON.stringify({result:JSON.parse(task.expected),analysis:'Worked verification'})).correct,true);
  assert.equal(assessOutput(task,task.prompt+'\n'+task.expected).correct,false);
 }
});

test('a weighted billing benchmark can be reconciled from the generated CSV',()=>{
 const task=randomTask({category:6+7*10});
 assert.equal(task.kind,'billing-audit-weighted-deviation');
 const csv=task.prompt.split('\n\n')[1].split('\n');
 assert.equal(csv.shift(),'record,office,contractCents,billedCents,weight,flag');
 const weightedDelta=Array(8).fill(0), exposureTotal=Array(8).fill(0);
 for(const line of csv){
  const [,office,contract,billed,weight]=line.split(',').map(Number);
  weightedDelta[office]+=(billed-contract)*weight;
  exposureTotal[office]+=weight;
 }
 assert.deepEqual(JSON.parse(task.expected),{weightedDelta,exposureTotal});
});

import {runAgent} from '../src/engine.mjs';
import {writeFile} from 'node:fs/promises';
const config={network:'testnet',rpc:'wss://testnet.flop.network/',totalBudgetFlop:null,minimumMultiplierPercent:110,modelPreference:['fixture'],channelDurationSeconds:1200,intervalSeconds:1,retrySeconds:1,discoveryCandidatesPerRound:1,officialOffers:'https://official.example',endpointDirectory:'https://directory.example',tasks:{mode:'random-benchmark'}};
function runnerAdapter(selected,{wait=false,minimum='100'}={}){
 let disposed=0,rejectWait;const observed=[];
 const adapter={connection:async()=>({api:{disconnect:async()=>{},rpc:{chain:{getFinalizedHead:async()=>({}),getHeader:async()=>({number:{toString:()=> '100'}})}}}}),closeConnection:async()=>{},
 prepare:async(draft,hooks)=>{observed.push(draft);await hooks.saveIntent({fixture:true});return {plan:{...selected,minimumEscrowRaw:minimum},dispose:async()=>{disposed++;rejectWait?.(Error('WALLET_EXECUTION_STOPPED'));},execute:async()=>{await hooks.beforeWrite('chain-submit');if(wait)return new Promise((_resolve,reject)=>{rejectWait=reject;});return {reply:'3',settlementVerification:'FINALIZED_EXACT',observation:{kind:'SETTLED'}};}};}};
 return {adapter,observed,get disposed(){return disposed;}};
}
const selected={miner:'fixture',endpoint:'https://fixture.example',model:'fixture',precision:2,modelHash:'0x11',measuredRoot:'0x22',decodePolicyHash:'0x33',escrowRaw:'110',offerMinimumRaw:'100',offerExpiry:'200'};
test('unattended one-shot carries exact amount, duration and identity to session preparation',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected);
 await runAgent({root,config,wallet:{address:'fixture'},once:true,adapter:h.adapter,discoverMiner:async()=>selected,createTask:()=>task});
 const rows=await store.list();assert.equal(rows[0].status,'COMPLETE');assert.equal(h.observed[0].maxCostRaw,'110');assert.equal(h.observed[0].maxDurationSeconds,1200);assert.equal(h.disposed,1);
});
test('changed minimum discards unsigned preparation without funding',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected,{minimum:'101'});
 await runAgent({root,config,wallet:{address:'fixture'},once:true,adapter:h.adapter,discoverMiner:async()=>selected,createTask:()=>task});
 const [row]=await store.list();assert.equal(row.status,'RESELECT');assert.equal(row.errorCode,'MINIMUM_CHANGED_RESELECT');assert.equal(row.journal.length,0);
});
test('Stop -Now interrupts a waiting session and preserves its single original submission',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected,{wait:true});
 await runAgent({root,config,wallet:{address:'fixture'},adapter:h.adapter,discoverMiner:async()=>selected,createTask:()=>task,emit:event=>{if(event.event==='candidate-selected')void writeFile(resolve(store.root,'stop-now'),'stop');}});
 const rows=await store.list();assert.equal(rows.length,1);assert.equal(rows[0].status,'UNKNOWN');assert.equal(rows[0].journal.length,1);assert.ok(h.disposed>=1);
});

test('unsigned insufficient balance exposes the exact required amount as retryable funding wait',async t=>{
 const store=await fixture(t);
 const error=Object.assign(Error('WALLET_BALANCE_INSUFFICIENT'),{requiredRaw:'112',spendableRaw:'111'});
 const result=await executeRecorded({store,candidate,task,session:async()=>{throw error;}});
 assert.equal(result.status,'WAITING_FUNDS');assert.equal(result.requiredRaw,'112');assert.equal(result.journal.length,0);
 const submitted=await executeRecorded({store,candidate,task,session:async h=>{await h.beforeWrite('chain-submit');throw error;}});
 assert.equal(submitted.status,'UNKNOWN');assert.equal(submitted.requiredRaw,undefined);
});
test('auto funding reselects fresh terms and retries the same queued task before its single paid submission',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected),original=h.adapter.prepare;
 await writeFile(resolve(root,'queue.json'),JSON.stringify([task]));
 let prepared=0,discovered=0,funded=0;
 h.adapter.prepare=async(...args)=>{if(++prepared===1)throw Object.assign(Error('WALLET_BALANCE_INSUFFICIENT'),{requiredRaw:'112'});return original(...args);};
 const events=[];
 await runAgent({root,config:{...config,tasks:{queueFile:'queue.json'}},wallet:{address:'fixture'},once:true,adapter:h.adapter,
 discoverMiner:async()=>{discovered++;return selected;},
 faucet:{ensureFunds:async options=>{funded++;assert.equal(options.requiredRaw,'112');assert.ok(options.signal instanceof AbortSignal);return {ready:true};}},emit:e=>events.push(e)});
 assert.equal(funded,1);assert.equal(discovered,2);
 const rows=await store.list();assert.equal(rows.length,2);assert.equal(rows[0].status,'RESELECT_AFTER_FUNDING');assert.equal(rows[1].status,'COMPLETE');
 assert.equal(rows[0].task.id,rows[1].task.id);assert.equal(rows.reduce((n,r)=>n+r.journal.length,0),1);
 assert.ok(events.some(e=>e.event==='funds-ready-reselecting'));
});
test('faucet cooldown pauses discovery and new jobs, while Stop remains responsive',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected);let discoveries=0,claims=0;
 h.adapter.prepare=async()=>{throw Object.assign(Error('WALLET_BALANCE_INSUFFICIENT'),{requiredRaw:'112'});};
 const timer=setTimeout(()=>void writeFile(resolve(store.root,'stop'),'stop'),1200);t.after(()=>clearTimeout(timer));
 await runAgent({root,config,wallet:{address:'fixture'},adapter:h.adapter,discoverMiner:async()=>{discoveries++;return selected;},createTask:()=>task,
 faucet:{ensureFunds:async()=>{claims++;return {ready:false,reason:'FAUCET_COOLDOWN',nextCheckAt:new Date(Date.now()+86400000).toISOString()};}}});
 assert.equal(discoveries,1);assert.equal(claims,1);assert.equal((await store.list()).length,1);
});
test('dry run cannot claim faucet and paid ambiguous outcomes cannot trigger funding recovery',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected);let claims=0;
 const faucet={ensureFunds:async()=>{claims++;throw Error('NO_FUNDING_ALLOWED');}};
 await runAgent({root,config,wallet:{address:'fixture'},dryRun:true,once:true,adapter:h.adapter,discoverMiner:async()=>selected,createTask:()=>task,faucet});
 assert.equal(claims,0);assert.equal((await store.list()).length,0);
 h.adapter.prepare=async(_draft,hooks)=>({plan:{...selected,minimumEscrowRaw:'100'},dispose:async()=>{},execute:async()=>{await hooks.beforeWrite('chain-submit');throw Object.assign(Error('WALLET_BALANCE_INSUFFICIENT'),{requiredRaw:'112'});}});
 await runAgent({root,config,wallet:{address:'fixture'},once:true,adapter:h.adapter,discoverMiner:async()=>selected,createTask:()=>task,faucet});
 assert.equal(claims,0);assert.equal((await store.list())[0].status,'UNKNOWN');
});

test('a market refresh keeps an unsigned queue item available for the next fresh selection',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..');
 await writeFile(resolve(root,'queue.json'),JSON.stringify([task]));
 const first=runnerAdapter(selected,{minimum:'101'});
 await runAgent({root,config:{...config,tasks:{queueFile:'queue.json'}},wallet:{address:'fixture'},once:true,adapter:first.adapter,discoverMiner:async()=>selected});
 const next=runnerAdapter(selected);
 await runAgent({root,config:{...config,tasks:{queueFile:'queue.json'}},wallet:{address:'fixture'},once:true,adapter:next.adapter,discoverMiner:async()=>selected});
 const rows=await store.list();assert.equal(rows[0].status,'RESELECT');assert.equal(rows[1].status,'COMPLETE');assert.equal(rows[0].task.id,rows[1].task.id);assert.equal(rows[0].journal.length,0);
});

test('an empty wallet requests its starter before any miner discovery',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected);let balance='0',funded=0,discoveries=0;
 h.adapter.account=async()=>({spendableRaw:balance});
 await runAgent({root,config:{...config,faucet:{enabled:true}},wallet:{address:'fixture'},once:true,adapter:h.adapter,
  discoverMiner:async()=>{assert.equal(balance,'1000');discoveries++;return selected;},createTask:()=>task,
  faucet:{ensureFunds:async options=>{assert.equal(options.requiredRaw,'1');funded++;balance='1000';return {ready:true};}}});
 assert.equal(funded,1);assert.equal(discoveries,1);assert.equal((await store.list())[0].status,'COMPLETE');
});
test('funding retries do not repeat miner discovery and persisted waits remain bound to payer',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected),original=h.adapter.prepare;
 let calls=0,prepares=0,discoveries=0;
 h.adapter.prepare=async(...args)=>{if(++prepares===1)throw Object.assign(Error('WALLET_BALANCE_INSUFFICIENT'),{requiredRaw:'112'});return original(...args);};
 await runAgent({root,config,wallet:{address:'fixture'},adapter:h.adapter,createTask:()=>task,
  discoverMiner:async()=>{discoveries++;return selected;},
  faucet:{ensureFunds:async()=>++calls<3?{ready:false,reason:'faucet_busy',nextCheckAt:new Date(Date.now()+5).toISOString()}:{ready:true}},
  emit:e=>{if(e.event==='job-finished'&&e.status==='COMPLETE')void writeFile(resolve(store.root,'stop'),'stop');}});
 assert.equal(calls,3);assert.equal(discoveries,2);
 const rows=await store.list();assert.equal(rows[0].paymentAddress,'fixture');assert.equal(rows[0].status,'RESELECT_AFTER_FUNDING');assert.equal(rows[1].status,'COMPLETE');
});


test('restart resumes only the matching payer funding target before discovery',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected);
 await executeRecorded({store,candidate:selected,task,paymentAddress:'fixture',session:async()=>{throw Object.assign(Error('WALLET_BALANCE_INSUFFICIENT'),{requiredRaw:'112'});}});
 let claims=0,discoveries=0;
 await runAgent({root,config,wallet:{address:'fixture'},once:true,adapter:h.adapter,
  discoverMiner:async()=>{discoveries++;return selected;},
  faucet:{ensureFunds:async o=>{claims++;assert.equal(o.requiredRaw,'112');return {ready:false,reason:'faucet_busy',nextCheckAt:new Date(Date.now()+300000).toISOString()};}}});
 assert.equal(claims,1);assert.equal(discoveries,0);assert.equal((await store.list()).length,1);
 await runAgent({root,config,wallet:{address:'different-payer'},once:true,adapter:h.adapter,createTask:()=>task,
  discoverMiner:async()=>{discoveries++;return selected;},faucet:{ensureFunds:async()=>{throw Error('WRONG_PAYER_FUNDING');}}});
 assert.equal(discoveries,1);assert.equal((await store.list()).at(-1).status,'COMPLETE');
});

test('funding can read balance independently of a broken payment socket and releases its reader',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected);let closed=0,checks=0;
 h.adapter.account=async()=>{throw Error('BROKEN_SOCKET');};
 const reader={account:async()=>({spendableRaw:'0'}),closeConnection:async()=>{closed++;}};
 await runAgent({root,config:{...config,faucet:{enabled:true}},wallet:{address:'fixture'},once:true,adapter:h.adapter,fundingAdapter:reader,
  discoverMiner:async()=>selected,createTask:()=>task,
  faucet:{ensureFunds:async o=>{assert.equal(o.adapter,reader);checks++;return {ready:true};}}});
 assert.equal(checks,1);assert.equal(closed,1);assert.equal((await store.list())[0].status,'COMPLETE');
});


const starterPolicy={enabled:true,preferredBalanceRaw:'900',minimumEscrowRaw:'100',maximumMinimumRaw:'100',directoryFile:'starter.json',modelPreference:['fixture'],channelDurationSeconds:600};
test('starter payment runs cheaply once, waits for refill, then restores the original worker config',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..');const first=runnerAdapter(selected);let balance='200',claims=0;
 first.adapter.account=async()=>({spendableRaw:balance});const c={...config,directoryFile:'preferred.json',bootstrap:starterPolicy};
 await runAgent({root,config:c,wallet:{address:'fixture'},once:true,adapter:first.adapter,discoverMiner:async o=>{assert.equal(o.config.directoryFile,'starter.json');return {...selected,paymentFloorRaw:'100'};},createTask:()=>task});
 assert.equal((await store.list())[0].candidate.routingPhase,'bootstrap');assert.equal(first.observed[0].maxDurationSeconds,600);
 balance='50';
 await runAgent({root,config:c,wallet:{address:'fixture'},once:true,adapter:first.adapter,discoverMiner:async()=>{throw Error('MUST_WAIT_FOR_REFILL');},faucet:{ensureFunds:async o=>{claims++;assert.equal(o.requiredRaw,'900');return {ready:false,reason:'FAUCET_COOLDOWN'};}}});
 assert.equal(claims,1);assert.equal((await store.list()).length,1);
 balance='1000';
 await runAgent({root,config:c,wallet:{address:'fixture'},once:true,adapter:first.adapter,discoverMiner:async o=>{assert.equal(o.config.directoryFile,'preferred.json');return selected;},createTask:()=>task});
 assert.equal((await store.list()).at(-1).candidate.routingPhase,'preferred');
});
test('an unfunded expensive preferred preview does not trap the initial wallet outside the starter pool',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected);h.adapter.account=async()=>({spendableRaw:'200'});
 await executeRecorded({store,candidate:selected,task,paymentAddress:'fixture',session:async()=>{throw Object.assign(Error('WALLET_BALANCE_INSUFFICIENT'),{requiredRaw:'900'});}});
 await runAgent({root,config:{...config,bootstrap:starterPolicy},wallet:{address:'fixture'},once:true,adapter:h.adapter,discoverMiner:async()=>selected,createTask:()=>task,faucet:{ensureFunds:async()=>{throw Error('SHOULD_NOT_REQUEST_REFILL_BEFORE_STARTER');}}});
 const rows=await store.list();assert.equal(rows[0].status,'RESELECT_BOOTSTRAP');assert.equal(rows[1].status,'COMPLETE');
});


test('starter escrow fits but transient opening fee does not: no refill request and no signature',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected);h.adapter.account=async()=>({spendableRaw:'200'});
 h.adapter.prepare=async()=>{throw Object.assign(Error('WALLET_BALANCE_INSUFFICIENT'),{requiredRaw:'300',spendableRaw:'200'});};
 await runAgent({root,config:{...config,bootstrap:starterPolicy},wallet:{address:'fixture'},once:true,adapter:h.adapter,discoverMiner:async()=>selected,createTask:()=>task,faucet:{ensureFunds:async()=>{throw Error('MUST_WAIT_FOR_FEES_NOT_REFILL');}}});
 const [row]=await store.list();assert.equal(row.status,'WAITING_FEES');assert.equal(row.requiredRaw,'300');assert.equal(row.journal.length,0);
});

test('continuous mode isolates old uncertain jobs and can buy a distinct job while maintenance checks faucet',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected);h.adapter.account=async()=>({spendableRaw:'200'});h.adapter.reconcile=async()=>({kind:'UNKNOWN',settlementVerification:'NOT_VERIFIED'});
 await executeRecorded({store,candidate:{...selected,miner:'old-miner',routingPhase:'bootstrap'},task,paymentAddress:'fixture',session:async hooks=>{await hooks.saveIntent({fixture:true});await hooks.beforeWrite('chain-submit');throw Error('UNCONFIRMED');}});
 const continuousEvents=[];let checked=0;await runAgent({emit:e=>continuousEvents.push(e),root,config:{...config,bootstrap:starterPolicy,continuous:{enabled:true,directoryFile:'pool.json',reserveRaw:'10',checkSeconds:30}},wallet:{address:'fixture'},once:true,adapter:h.adapter,createTask:()=>({...task,id:'new-task'}),faucet:{ensureFunds:async o=>{assert.equal(o.claimWhenEligible,true);checked++;return {ready:true};}},discoverMiner:async o=>{assert.ok(o.config.excludedMiners.includes('old-miner'));assert.equal(o.config.directoryFile,'pool.json');assert.equal(o.config.maximumEscrowRaw,'190');return selected;}});
 const rows=await store.list();assert.equal(rows.length,2,JSON.stringify(continuousEvents));assert.equal(rows[0].status,'UNKNOWN');assert.equal(rows[1].status,'COMPLETE');assert.equal(checked,1);
});

test('continuous purchases ignore a saved future pacing delay and advance immediately between funded jobs',{timeout:5000},async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected);h.adapter.account=async()=>({spendableRaw:'1000'});h.adapter.reconcile=async()=>({kind:'UNKNOWN',settlementVerification:'NOT_VERIFIED'});
 await store.init();const pacing={version:1,lastJobId:'old',nextPurchaseAt:'2099-01-01T00:00:00.000Z'};await writeFile(resolve(store.root,'continuous-state.json'),JSON.stringify(pacing));
 await writeFile(resolve(root,'queue.json'),JSON.stringify([{...task,id:'first'},{...task,id:'second'}]));const events=[];
 await runAgent({root,config:{...config,intervalSeconds:86400,tasks:{queueFile:'queue.json'},continuous:{enabled:true,directoryFile:'pool.json',reserveRaw:'0',checkSeconds:30}},wallet:{address:'fixture'},adapter:h.adapter,discoverMiner:async()=>selected,faucet:{ensureFunds:async()=>({ready:true})},emit:e=>events.push(e)});
 const rows=await store.list();assert.deepEqual(rows.map(r=>r.status),['COMPLETE','COMPLETE']);assert.deepEqual(rows.map(r=>r.task.id),['first','second']);assert.ok(!events.some(e=>e.event==='purchase-paced'));
});

test('a full miner is excluded from the next selection of the same job without a submission',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),alternative={...selected,miner:'alternate-miner'};
 const first=runnerAdapter(selected),second=runnerAdapter(alternative);
 await writeFile(resolve(root,'queue.json'),JSON.stringify([task]));
 let selections=0;
 const adapter={...first.adapter,account:async()=>({spendableRaw:'1000'}),prepare:async (draft,hooks)=>{
  if(draft.miner===alternative.miner)return second.adapter.prepare(draft,hooks);
  const prepared=await first.adapter.prepare(draft,hooks);
  return {...prepared,execute:async()=>{throw Error('MINER_CAPACITY_FULL_RESELECT');}};
 }};
 await runAgent({root,config:{...config,tasks:{queueFile:'queue.json'},continuous:{enabled:true,directoryFile:'pool.json',reserveRaw:'0',checkSeconds:30}},
  wallet:{address:'fixture'},adapter,faucet:{ensureFunds:async()=>({ready:true})},
  discoverMiner:async ({config:round})=>{
   if(selections++===0)return selected;
   assert.ok(round.excludedMiners.includes(selected.miner));
   return alternative;
  }});
 const rows=await store.list();
 assert.deepEqual(rows.map(row=>row.status),['RESELECT','COMPLETE']);
 assert.deepEqual(rows.map(row=>row.task.id),[task.id,task.id]);
 assert.equal(rows[0].errorCode,'MINER_CAPACITY_FULL_RESELECT');
 assert.equal(rows[0].journal.length,0);
 assert.equal(rows[1].candidate.miner,alternative.miner);
});

test('a verified response awaiting background settlement is retained without reporting paid success',async t=>{
 const store=await fixture(t);const result=await executeRecorded({store,candidate,task,session:async h=>{await h.beforeWrite('chain-submit');await h.saveVerified({verified:true},{payable:'110'},'3');throw Object.assign(Error('pending'),{code:'RECONCILIATION_UNKNOWN'});}});
 assert.equal(result.status,'VERIFIED_PAYMENT_PENDING');assert.equal(result.output,'3');assert.ok(result.privateReceipt);assert.notEqual(result.settlementVerification,'FINALIZED_EXACT');
});
test('all six engineering workloads provide sizable datasets and reject incorrect computed results',()=>{
 for(let category=0;category<6;category++){const task=randomTask({category});assert.equal(task.workloadVersion,4);assert.ok(task.prompt.length>=28*1024);assert.ok(Buffer.byteLength(task.prompt)+512+task.maxTokens<=32768);assert.equal(task.maxTokens,1000);assert.ok(task.prompt.endsWith('/no_think'));assert.equal(assessOutput(task,JSON.stringify({result:{wrong:1},analysis:'wrong'})).correct,false);}
});

test('an exact finalized opening rejection releases routing without pretending it was inference or payment',async t=>{
 const store=await fixture(t),result=await executeRecorded({store,candidate,task,session:async h=>{await h.beforeWrite('chain-submit',{txHash:'0x'+'11'.repeat(32)});throw Object.assign(Error('open failed'),{code:'TRANSACTION_FINALIZED_FAILED'});}});
 assert.equal(result.status,'FAILED_ON_CHAIN');assert.equal(result.fundingOutcome,'FINALIZED_REJECTED');assert.notEqual(result.settlementVerification,'FINALIZED_EXACT');assert.equal(result.output,undefined);
});
test('32B variants preserve every benchmark kind while fitting the smaller context',()=>{
 for(let category=0;category<TASK_POOL_SIZE;category++){
  const compact=randomTask({category,tableBytes:13*1024});
  assert.equal(compact.kind,randomTask({category}).kind);
  assert.ok(Buffer.byteLength(compact.prompt)>=13*1024);
  assert.ok(Buffer.byteLength(compact.prompt)+512+compact.maxTokens<=16384);
 }
});
test('a definitive RPC pool rejection releases the job for a new miner and keeps public diagnostics',async t=>{
 const store=await fixture(t);
 const inner=Object.assign(Error('RPC_TRANSACTION_REJECTED'),{code:'RPC_TRANSACTION_REJECTED',rpcReason:'PRIORITY_TOO_LOW',rpcErrorCode:1014});
 const result=await executeRecorded({store,candidate,task,session:async hooks=>{
  await hooks.beforeWrite('chain-submit',{txHash:'0x'+'11'.repeat(32)});
  throw Object.assign(Error('SDK wrapper'),{cause:inner});
 }});
 assert.equal(result.status,'RESELECT');
 assert.equal(result.fundingOutcome,'RPC_REJECTED_BEFORE_INCLUSION');
 assert.deepEqual(result.rpcRejection,{reason:'PRIORITY_TOO_LOW',code:1014});
});
