import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {Store,quarantineInterrupted} from '../src/store.mjs';
import {executeRecorded} from '../src/engine.mjs';
import {markupMinimum,normalizeDirectory} from '../src/discovery.mjs';
import {randomTask,assessOutput} from '../src/tasks.mjs';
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
test('generated tasks have distinct IDs and strict output scoring does not reward prompt echoes',()=>{const ids=new Set();for(let i=0;i<100;i++){const t=randomTask();assert.equal(ids.has(t.id),false);ids.add(t.id);assert.equal(assessOutput(t,t.expected).correct,true);assert.equal(assessOutput(t,t.prompt+'\\n'+t.expected).correct,false);}});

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
 const [row]=await store.list();assert.equal(row.status,'FAILED_NO_SEND');assert.equal(row.errorCode,'MINIMUM_CHANGED_RESELECT');assert.equal(row.journal.length,0);
});
test('Stop -Now interrupts a waiting session and preserves its single original submission',async t=>{
 const store=await fixture(t),root=resolve(store.root,'..'),h=runnerAdapter(selected,{wait:true});
 await runAgent({root,config,wallet:{address:'fixture'},adapter:h.adapter,discoverMiner:async()=>selected,createTask:()=>task,emit:event=>{if(event.event==='candidate-selected')void writeFile(resolve(store.root,'stop-now'),'stop');}});
 const rows=await store.list();assert.equal(rows.length,1);assert.equal(rows[0].status,'UNKNOWN');assert.equal(rows[0].journal.length,1);assert.ok(h.disposed>=1);
});
