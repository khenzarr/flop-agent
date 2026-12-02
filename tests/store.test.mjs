import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile,rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {Store,quarantineInterrupted} from '../src/store.mjs';
const root=async t=>{const value=await mkdtemp(join(tmpdir(),'flopagent-store-'));t.after(()=>rm(value,{recursive:true,force:true}));return value;};
const record=()=>({id:randomUUID(),createdAt:new Date().toISOString(),status:'PREPARING',journal:[],counter:0});
test('same-file readers and updates across store instances retain complete atomic journals',async t=>{
 const dir=await root(t),a=new Store(dir),b=new Store(dir),r=record();await a.write(r);
 const writers=Array.from({length:30},(_,i)=>(i%2?a:b).update(r.id,v=>{v.counter++;v.journal.push({kind:'read-fixture'});}));
 const readers=Array.from({length:100},()=>b.read(r.id));
 await Promise.all([...writers,...readers]);const result=await a.read(r.id);
 assert.equal(result.counter,30);assert.equal(result.journal.length,30);
});
test('Windows sharing violations retry only the same atomic replacement',async t=>{
 const dir=await root(t),calls=[];let failures=3;
 const store=new Store(dir,{platform:'win32',renameFile:async(from,to)=>{
  calls.push({from,to});if(failures-->0)throw Object.assign(Error('sharing'),{code:'EPERM'});await rename(from,to);
 }});
 const r=record();await store.write(r);assert.equal((await store.read(r.id)).id,r.id);assert.equal(calls.length,4);
 assert.ok(calls.every(c=>c.from===calls[0].from&&c.to===calls[0].to));
});
test('an unretryable replacement failure preserves the previous durable record',async t=>{
 const dir=await root(t),initial=new Store(dir),r=record();await initial.write(r);
 const broken=new Store(dir,{platform:'win32',renameFile:async()=>{throw Object.assign(Error('disk'),{code:'ENOSPC'});}});
 await assert.rejects(broken.write({...r,counter:99}),error=>error.code==='ENOSPC');
 assert.equal((await initial.read(r.id)).counter,0);
});
test('concurrent acquisition after a stale process lock admits exactly one owner',async t=>{
 const dir=await root(t),a=new Store(dir),b=new Store(dir);await a.init();
 const child=spawn(process.execPath,['-e','process.exit(0)'],{stdio:'ignore'});const deadPid=child.pid;await once(child,'exit');
 await writeFile(join(dir,'.local','process.lock'),JSON.stringify({pid:deadPid,token:'old-owner'}));
 const result=await Promise.allSettled([a.acquire(),b.acquire()]);
 assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(result.find(r=>r.status==='rejected').reason.message,'AGENT_ALREADY_RUNNING');
 await result.find(r=>r.status==='fulfilled').value();
 const release=await b.acquire();await release();
});
test('a release cannot remove a replacement owner with the same PID',async t=>{
 const dir=await root(t),store=new Store(dir),release=await store.acquire();
 const path=join(dir,'.local','process.lock');await writeFile(path,JSON.stringify({pid:process.pid,token:'replacement'}));
 await release();assert.equal(JSON.parse(await readFile(path,'utf8')).token,'replacement');
});
test('interrupted submitted work is quarantined while its verified answer and claim survive',async t=>{
 const dir=await root(t),store=new Store(dir),r=record();r.status='VERIFIED_PAYMENT_PENDING';r.output='fixture answer';r.privateClaim={fixture:true};r.journal=[{kind:'chain-submit'}];
 await store.write(r);await quarantineInterrupted(store);const saved=await store.read(r.id);
 assert.equal(saved.status,'UNKNOWN');assert.equal(saved.output,'fixture answer');assert.deepEqual(saved.privateClaim,{fixture:true});
});
