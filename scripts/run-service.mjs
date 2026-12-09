import {readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {dirname,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const projectRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');

export async function launchAgentService({root=projectRoot,credentialDirectory=process.env.CREDENTIALS_DIRECTORY,configPath=process.env.FLOP_AGENT_CONFIG??resolve(root,'config.json'),command='run'}={}){
 if(!['run','doctor','discover','status','dry-run'].includes(command))throw Error('SERVICE_COMMAND_INVALID');
 let payload;
 if(command==='run'){
  if(!credentialDirectory)throw Error('SERVICE_CREDENTIAL_REQUIRED');
  let walletPassword;
  try{walletPassword=await readFile(resolve(credentialDirectory,'wallet-password'),'utf8');}
  catch{throw Error('SERVICE_CREDENTIAL_UNAVAILABLE');}
  if(!walletPassword||Buffer.byteLength(walletPassword)>4096)throw Error('SERVICE_CREDENTIAL_INVALID');
  payload=JSON.stringify({walletPassword});walletPassword='';
 }
 const child=spawn(process.execPath,[resolve(root,'src/cli.mjs'),command,'--config',resolve(configPath)],{cwd:root,stdio:['pipe','inherit','inherit']});
 const forward=signal=>{if(child.exitCode===null&&!child.killed)child.kill(signal);};
 const onTerm=()=>forward('SIGTERM'),onInt=()=>forward('SIGINT');
 process.on('SIGTERM',onTerm);process.on('SIGINT',onInt);
 try{
  const result=new Promise((accept,reject)=>{child.once('error',()=>reject(Error('SERVICE_CHILD_UNAVAILABLE')));child.once('exit',(code,signal)=>accept(code??(signal?1:0)));});
  child.stdin.on('error',()=>{});
  child.stdin.end(payload);payload='';
  return await result;
 }finally{process.removeListener('SIGTERM',onTerm);process.removeListener('SIGINT',onInt);payload='';}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 launchAgentService({command:process.argv[2]??'run'}).then(code=>{process.exitCode=code;}).catch(()=>{process.stderr.write('{"event":"service-launch-failed"}\n');process.exitCode=1;});
}