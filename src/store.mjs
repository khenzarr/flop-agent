import {mkdir,open,readFile,readdir,rename,unlink,rmdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
export const json = value => JSON.stringify(value,(_key,v)=>typeof v==='bigint'?v.toString():v instanceof Uint8Array?'0x'+Buffer.from(v).toString('hex'):v);
const fileQueues=new Map(),updateQueues=new Map();
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function queued(queues,key,action){
 const previous=queues.get(key)??Promise.resolve();
 const pending=previous.catch(()=>{}).then(action);queues.set(key,pending);
 try{return await pending;}finally{if(queues.get(key)===pending)queues.delete(key);}
}
async function acquisitionGuard(root,action){
 const guard=resolve(root,'acquire.guard'),started=Date.now();
 for(;;){
  try{await mkdir(guard,{mode:0o700});break;}
  catch(error){
   if(error.code!=='EEXIST')throw error;
   // This guard is held only during lock acquisition/recovery. A crashed or
   // corrupt guard is never removed blindly: doing so recreates the stale-lock race.
   if(Date.now()-started>=5000)throw Error('LOCK_NEEDS_INSPECTION');
   await sleep(25);
  }
 }
 try{return await action();}finally{await rmdir(guard);}
}
export class Store {
 constructor(root,{renameFile=rename,platform=process.platform}={}){
  this.root=resolve(root,'.local');this.renameFile=renameFile;this.platform=platform;
 }
 async init(){await mkdir(resolve(this.root,'runs'),{recursive:true,mode:0o700});}
 path(id){if(!/^[0-9a-f-]{36}$/.test(id))throw Error('INVALID_JOB_ID');return resolve(this.root,'runs',id+'.json');}
 async read(id){const path=this.path(id);return queued(fileQueues,path,async()=>JSON.parse(await readFile(path,'utf8')));}
 async list(){await this.init();const names=(await readdir(resolve(this.root,'runs'))).filter(x=>/^[0-9a-f-]{36}\.json$/.test(x));return (await Promise.all(names.map(x=>this.read(x.slice(0,-5))))).sort((a,b)=>a.createdAt.localeCompare(b.createdAt));}
 async write(record){
  await this.init();const target=this.path(record.id);
  return queued(fileQueues,target,async()=>{
   const tmp=target+'.'+randomUUID()+'.tmp',f=await open(tmp,'wx',0o600);
   try{await f.writeFile(json(record)+'\n');await f.sync();}finally{await f.close();}
   for(let attempt=0;;attempt++){
    try{await this.renameFile(tmp,target);break;}
    catch(error){
     // Windows readers in another process can briefly deny atomic replacement.
     // Retry these exact prepared bytes only; never delete the old record or replay a job.
     if(this.platform!=='win32'||!['EPERM','EACCES','EBUSY'].includes(error.code)||attempt>=20)throw error;
     await sleep(Math.min(20*(attempt+1),200));
    }
   }
   try{const dir=await open(resolve(this.root,'runs'),'r');try{await dir.sync();}finally{await dir.close();}}catch{}
   return record;
  });
 }
 update(id,change){
  return queued(updateQueues,this.path(id),async()=>{const record=await this.read(id);await change(record);return this.write(record);});
 }
 async acquire(){
  await this.init();const path=resolve(this.root,'process.lock'),token=randomUUID();
  await acquisitionGuard(this.root,async()=>{
   let owner;
   try{owner=JSON.parse(await readFile(path,'utf8'));}
   catch(error){if(error.code!=='ENOENT')throw Error('LOCK_NEEDS_INSPECTION');}
   if(owner!==undefined){
    if(!Number.isSafeInteger(owner.pid)||owner.pid<=0)throw Error('LOCK_NEEDS_INSPECTION');
    try{process.kill(owner.pid,0);throw Error('AGENT_ALREADY_RUNNING');}
    catch(error){if(error.code!=='ESRCH')throw error;}
    // All process.lock creators and stale recovery run under the same guard.
    // No other starter can install a new owner between this read and unlink.
    await unlink(path);
   }
   const file=await open(path,'wx',0o600);
   try{await file.writeFile(json({pid:process.pid,token,createdAt:new Date().toISOString()}));await file.sync();}
   finally{await file.close();}
  });
  return async()=>acquisitionGuard(this.root,async()=>{
   let owner;try{owner=JSON.parse(await readFile(path,'utf8'));}catch(error){if(error.code==='ENOENT')return;throw Error('LOCK_NEEDS_INSPECTION');}
   if(owner.pid===process.pid&&owner.token===token)await unlink(path);
  });
 }
}
export async function quarantineInterrupted(store){
 for(const record of await store.list())if(['PREPARING','RUNNING','SIGNING','VERIFIED_PAYMENT_PENDING'].includes(record.status)){
  await store.update(record.id,r=>{r.status=r.journal.some(j=>j.kind==='chain-submit'||j.kind==='miner-post')?'UNKNOWN':'FAILED_NO_SEND';r.errorCode='INTERRUPTED';});
 }
}
