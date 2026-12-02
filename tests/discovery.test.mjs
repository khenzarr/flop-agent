import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cryptoWaitReady,encodeAddress} from '@polkadot/util-crypto';
import {computeChannel} from '@flop-labs/sdk';
import {verifyEndpointEvidence,normalizeDirectory} from '../src/discovery.mjs';
const {signSessionInfo}=await import(new URL('./miner-admission.js',import.meta.resolve('@flop-labs/sdk')));
await cryptoWaitReady();
const key=computeChannel.SessionKey.fromSeed(new Uint8Array(32).fill(73));
const genesis=new Uint8Array(32).fill(1),account=new Uint8Array(32).fill(2),challenge=new Uint8Array(32).fill(3);
const identity={requestedSlug:'qwen/qwen3-8b',registryModel:'Qwen',registryVersion:'1',modelHash:new Uint8Array(32).fill(4),precision:2,decodePolicyHash:new Uint8Array(32).fill(5),measuredRoot:new Uint8Array(32).fill(6)};
const expected={challenge,genesisHash:genesis,account,enclaveKey:key.publicKey};
test('endpoint proof binds registered identity and miner offer key while allowing signed backend name',()=>{
 const proof=signSessionInfo(key,challenge,{genesisHash:genesis,account,modelIdentity:{...identity,backendModelName:'operator-backend'},ready:true,image:{version:'fixture',revision:'1'}});
 assert.ok(verifyEndpointEvidence(proof,expected,identity));
 assert.equal(verifyEndpointEvidence(proof,{...expected,challenge:new Uint8Array(32).fill(9)},identity),undefined);
 assert.equal(verifyEndpointEvidence(proof,expected,{...identity,precision:1}),undefined);
 assert.equal(verifyEndpointEvidence(proof,{...expected,account:new Uint8Array(32).fill(8)},identity),undefined);
});
test('directory cannot authorize a signature or bypass public HTTPS validation',()=>{
 const miner=encodeAddress(account,42),base={offer:{miner,modelHash:'0x'+'11'.repeat(32),precision:2},model_slug:'qwen/qwen3-8b',endpoint:'https://miner.example'};
 const config={modelPreference:['qwen/qwen3-8b'],excludedMiners:[]};
 assert.equal(normalizeDirectory({data:[base]},config).length,1);
 assert.equal(normalizeDirectory({data:[base]}, {...config,excludedMiners:[miner]}).length,0);
 assert.equal(normalizeDirectory({data:[{...base,endpoint:'http://127.0.0.1:8645'}]},config).length,0);
 assert.equal(normalizeDirectory({data:[{...base,model_slug:'unknown'}]},config).length,0);
});
