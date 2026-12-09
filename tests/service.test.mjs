import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {launchAgentService} from '../scripts/run-service.mjs';

test('service keeps the wallet password out of child arguments and environment and supplies stdin',async()=>{
 const root=await mkdtemp(join(tmpdir(),'flop-service-'));
 try{
  await mkdir(join(root,'src'));await mkdir(join(root,'credentials'));
  const secret='fixture-wallet-password';
  await writeFile(join(root,'credentials','wallet-password'),secret);
  await writeFile(join(root,'src','cli.mjs'),`let text='';for await(const c of process.stdin)text+=c;const p=JSON.parse(text);const leaked=process.argv.some(x=>x.includes(p.walletPassword))||Object.values(process.env).some(x=>x.includes(p.walletPassword));process.exitCode=p.walletPassword===${JSON.stringify(secret)}&&!leaked?0:7;`);
  assert.equal(await launchAgentService({root,credentialDirectory:join(root,'credentials')}),0);
 }finally{await rm(root,{recursive:true,force:true});}
});
test('service preserves a failing child exit code',async()=>{
 const root=await mkdtemp(join(tmpdir(),'flop-service-'));
 try{await mkdir(join(root,'src'));await writeFile(join(root,'src','cli.mjs'),'process.exitCode=9;');assert.equal(await launchAgentService({root,command:'status'}),9);}
 finally{await rm(root,{recursive:true,force:true});}
});
test('service rejects missing credential before starting a wallet process',async()=>{
 await assert.rejects(launchAgentService({credentialDirectory:undefined}),/SERVICE_CREDENTIAL_REQUIRED/);
});