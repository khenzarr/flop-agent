import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Keyring} from '@polkadot/keyring';
import {cryptoWaitReady,blake2AsU8a,signatureVerify} from '@polkadot/util-crypto';
import {createHeadlessSigner} from '../src/session.mjs';
import {TESTNET_GENESIS} from '../src/protocol/constants.mjs';
await cryptoWaitReady();
const pair=()=>new Keyring({type:'sr25519'}).addFromSeed(new Uint8Array(32).fill(103));
const payload=p=>({address:p.address,genesisHash:TESTNET_GENESIS,version:4,tip:'0x00',transactionVersion:'0x02',method:'0x010203'});
for(const length of [100,300]) test('headless signer signs exact payload bytes, length '+length,async()=>{
 const p=pair();const raw=new Uint8Array(length).fill(7);let encoded=0;
 const signer=createHeadlessSigner({registry:{createType:(type,value,options)=>{assert.equal(type,'ExtrinsicPayload');assert.equal(options.version,4);encoded++;return {toU8a:opts=>{assert.equal(opts.method,true);return raw;}};}}},p);
 const result=await signer(payload(p));
 assert.equal(encoded,1);assert.equal(signatureVerify(length>256?blake2AsU8a(raw,256):raw,result.signature,p.address).isValid,true);
 p.lock();await assert.rejects(signer(payload(p)),/WALLET_LOCKED/);
});
test('wrong wallet, genesis, tip or transaction version never reaches signing',async()=>{
 const p=pair();let signed=0;const api={registry:{createType:()=>{signed++;throw Error('UNEXPECTED_SIGNING');}}};
 const sign=createHeadlessSigner(api,p);
 for(const change of [{address:'invalid'},{genesisHash:'0x'+'00'.repeat(32)},{tip:'1'},{transactionVersion:3}]) await assert.rejects(sign({...payload(p),...change}),/WALLET_PAYLOAD_MISMATCH/);
 assert.equal(signed,0);
});

test('an inference signer permits only the explicitly bounded priority tip',async()=>{
 const p=pair(),raw=new Uint8Array(100).fill(9),maximum=1000000000000n;
 const signer=createHeadlessSigner({registry:{createType:()=>({toU8a:()=>raw})}},p,{maxTipRaw:maximum});
 const result=await signer({...payload(p),tip:'0x'+maximum.toString(16)});
 assert.equal(signatureVerify(raw,result.signature,p.address).isValid,true);
 await assert.rejects(signer({...payload(p),tip:(maximum+1n).toString()}),/WALLET_PAYLOAD_MISMATCH/);
});
