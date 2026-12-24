import {connectResilientReadApi} from './protocol/rpc.mjs';
import {readFile,mkdtemp,rm,access} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {encodeAddress} from '@polkadot/util-crypto';
import {loadWallet,readWalletAddress} from './credentials.mjs';
import {WalletSdkAdapter,WALLET_SDK_VERSION} from './protocol/wallet-sdk.mjs';
import {discover} from './discovery.mjs';
import {runAgent,executeRecorded,validateConfig,formatFlop} from './engine.mjs';
import {Store,json} from './store.mjs';
import {randomTask} from './tasks.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const command=process.argv[2]??'doctor';
const flag=name=>{const i=process.argv.indexOf(name);return i<0?undefined:process.argv[i+1];};
const emit=value=>process.stdout.write(json({at:new Date().toISOString(),...value})+'\n');
const createAdapter=()=>new WalletSdkAdapter({reuseConnection:true,connect:connectResilientReadApi});
async function readSecrets(){let text='';for await(const chunk of process.stdin){text+=chunk;if(text.length>65536)throw Error('INVALID_CREDENTIAL_INPUT');}try{return JSON.parse(text.replace(/^\uFEFF/,''));}catch{throw Error('INVALID_CREDENTIAL_INPUT');}}
async function address(){try{return await readWalletAddress(root);}catch(e){if(e.code!=='WALLET_NOT_IMPORTED')throw e;return null;}}
async function main(){
 const config=validateConfig(JSON.parse(await readFile(resolve(flag('--config')??resolve(root,'config.json')),'utf8')));
 if(command==='status'){
  const rows=await new Store(root).list();emit({event:'status',wallet:await address(),jobs:rows.length,complete:rows.filter(r=>r.status==='COMPLETE').length,unknown:rows.filter(r=>r.status==='UNKNOWN').length,waitingFunds:rows.filter(r=>r.status==='WAITING_FUNDS').length,settledEscrowFlop:formatFlop(rows.filter(r=>r.status==='COMPLETE').reduce((n,r)=>n+BigInt(r.candidate.escrowRaw),0n)),airdrop:'UNVERIFIED',recent:rows.slice(-10).map(r=>({id:r.id,status:r.status,task:r.task.kind,model:r.candidate.model,correct:r.assessment?.correct??null}))});return;
 }
 if(command==='demo'){
  const demoRoot=await mkdtemp(resolve(tmpdir(),'flopagent-demo-'));const store=new Store(demoRoot);
  try{for(let i=0;i<3;i++){const task=randomTask();const result=await executeRecorded({store,task,candidate:{miner:'synthetic',model:'fixture',escrowRaw:'110'},session:async hooks=>{await hooks.saveIntent({fixture:true});await hooks.beforeWrite('wallet-sign');await hooks.beforeWrite('chain-submit');await hooks.saveVerified({fixture:true},{fixture:true},task.expected);return {reply:task.expected,settlementVerification:'FINALIZED_EXACT',observation:{fixture:true}};}});emit({event:'demo-job',mode:'SIMULATED_NO_NETWORK',status:result.status,correct:result.assessment.correct});}}
  finally{await rm(demoRoot,{recursive:true,force:true});}return;
 }
 if(command==='reconcile'){
  const store=new Store(root),release=await store.acquire(),adapter=createAdapter();
  try{for(const row of await store.list())if(row.privateIntent&&['UNKNOWN','VERIFIED_PAYMENT_PENDING'].includes(row.status)){
   const result=await adapter.reconcile({intent:row.privateIntent,claim:row.privateClaim});
   if(result.settlementVerification==='FINALIZED_EXACT'&&['SETTLED','REFUNDED'].includes(result.kind))await store.update(row.id,r=>{r.observation=result;r.settlementVerification='FINALIZED_EXACT';r.status=result.kind==='REFUNDED'?'REFUNDED':r.output?'COMPLETE':'PAYMENT_REPORTED';});
   emit({event:'reconciled',id:row.id,kind:result.kind,finality:result.settlementVerification});
  }}finally{try{await adapter.closeConnection();}finally{await release();}}return;
 }
 if(command==='doctor'){
  let did=false;try{await access(resolve(root,'.local/vault/did-key.dpapi'));did=true;}catch{}
  const imported=await address();emit({event:'installation',node:process.versions.node,sdk:WALLET_SDK_VERSION,walletImported:Boolean(imported),didStored:did,didRequiredForCompute:false,totalBudgetFlop:null,minimumMultiplierPercent:110,taskMode:config.tasks.mode,airdrop:'UNVERIFIED'});
  const adapter=createAdapter();try{const account=await adapter.account(imported??encodeAddress(new Uint8Array(32),42));emit({event:'network-verified',genesis:account.genesisHash,block:account.finalizedBlock,...(imported?{spendableFlop:formatFlop(account.spendableRaw)}:{}),writes:0});}finally{await adapter.closeConnection();}return;
 }
 if(!['run','dry-run','discover'].includes(command))throw Error('UNKNOWN_COMMAND');
 let wallet;
 if(command==='run'){const secrets=await readSecrets();wallet=await loadWallet(root,secrets);secrets.walletPassword='';}
 else wallet={address:await address()??encodeAddress(new Uint8Array(32),42)};
 try{
  if(command==='discover'){const adapter=createAdapter();try{emit({event:'discovery',candidate:await discover({adapter,root,config,address:wallet.address,emit}),writes:0});}finally{await adapter.closeConnection();}}
  else{
   const adapter=createAdapter();
   await runAgent({root,config,wallet,adapter,fundingAdapter:adapter,dryRun:command==='dry-run',once:process.argv.includes('--once'),emit});
  }
 }finally{wallet.lock?.();}
}
main().catch(error=>{const code=error?.code??error?.message;emit({event:'stopped',reason:typeof code==='string'&&/^[A-Z][A-Z0-9_]{2,79}$/.test(code)?code:'LOCAL_OR_PROVIDER_FAILURE'});process.exitCode=1;});
