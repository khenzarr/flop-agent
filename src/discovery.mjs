import {randomInt,randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {decodeAddress} from '@polkadot/util-crypto';
import {hexToU8a,u8aToHex} from '@polkadot/util';
import {listDirectSessionOffers} from '@flop-labs/sdk';
import {createMinerFetch,normalizeMinerEndpoint} from './protocol/wallet-network.mjs';
const sdkEntry=import.meta.resolve('@flop-labs/sdk');
const {createDirectSessionRuntime}=await import(new URL('./compute-channel/direct-session-chain.js',sdkEntry));
const admission=await import(new URL('./miner-admission.js',sdkEntry));

export const markupMinimum = value => (BigInt(value)*110n+99n)/100n;
export function verifyEndpointEvidence(proof,expected,identity){
 const backend=proof?.model_identity?.backend_model_name;
 if(typeof backend!=='string')return undefined;
 return admission.verifySessionInfoProof(proof,{...expected,modelIdentityHash:admission.modelIdentityHash({...identity,backendModelName:backend})});
}
export function normalizeDirectory(body,config){
 if(!Array.isArray(body?.data))throw Error('DIRECTORY_INVALID');
 const excluded=new Set(config.excludedMiners??[]);
 const candidates=[];
 for(const row of body.data){
  try{
   const miner=row.offer?.miner,model=row.model_slug,endpoint=normalizeMinerEndpoint(row.endpoint);
   if(typeof miner!=='string'||typeof model!=='string'||excluded.has(miner))continue;
   decodeAddress(miner);
   if(!config.modelPreference.includes(model))continue;
   if(!/^0x[0-9a-f]{64}$/i.test(row.offer.modelHash))continue;
   const key=miner+'|'+model+'|'+endpoint;
   if(!candidates.some(c=>c.key===key))candidates.push({key,miner,model,endpoint,modelHash:row.offer.modelHash,precision:row.offer.precision});
  }catch{}
 }
 return candidates.sort((a,b)=>config.modelPreference.indexOf(a.model)-config.modelPreference.indexOf(b.model));
}
async function getDirectory(config,root){
 if(config.directoryFile)return JSON.parse(await readFile(resolve(root,config.directoryFile),'utf8'));
 const response=await fetch(config.endpointDirectory,{redirect:'error',signal:AbortSignal.timeout(30000)});
 if(!response.ok)throw Error('DIRECTORY_UNAVAILABLE');
 const text=await response.text();if(Buffer.byteLength(text)>2*1024*1024)throw Error('DIRECTORY_TOO_LARGE');return JSON.parse(text);
}
export async function discover({adapter,config,root,address,emit=()=>{}}){
 const directory=normalizeDirectory(await getDirectory(config,root),config).filter(row=>!Buffer.from(decodeAddress(row.miner)).equals(Buffer.from(decodeAddress(address))));
 const identities=new Map();
 if(!directory.length)throw Error('NO_ENDPOINT_CANDIDATES');
 const {api,sdk,view}=await adapter.connection();
 try{
  const starting=randomInt(directory.length);
  for(let i=0;i<Math.min(directory.length,config.discoveryCandidatesPerRound);i++){
   const row=directory[(starting+i)%directory.length];
   try{
    const runtime=await createDirectSessionRuntime({api,signer:{address},miner:row.miner,endpoint:row.endpoint,model:row.model,via:'force',maxFlop:1n,maxDurationSeconds:config.channelDurationSeconds});
    let identity=identities.get(row.model);
    if(!identity){identity=await runtime.resolveIdentity();identities.set(row.model,identity);}
    if(u8aToHex(identity.modelHash).toLowerCase()!==row.modelHash.toLowerCase()||identity.precision!==row.precision)throw Error('MODEL_IDENTITY_MISMATCH');
    const listing=await listDirectSessionOffers({api,indexerUrl:config.officialOffers,miner:row.miner,modelHash:identity.modelHash,precision:identity.precision,maxFlop:(1n<<128n)-1n});
    const signed=listing.offers.filter(s=>!s.offer.forward&&s.offer.maxDuration>=runtime.maxDuration).sort((a,b)=>a.offer.minEscrow<b.offer.minEscrow?-1:1)[0];
    if(!signed)throw Error('NO_VERIFIED_OFFER');
    const proofFetch=createMinerFetch(row.endpoint,{allowProof:true});
    const challenge=Uint8Array.from(randomBytes(32));
    const proof=await admission.fetchSessionInfoProof(row.endpoint,challenge,proofFetch,2);
    if(!verifyEndpointEvidence(proof,{challenge,genesisHash:api.genesisHash.toU8a(),account:decodeAddress(row.miner),enclaveKey:signed.offer.enclaveKey},identity))throw Error('ENDPOINT_PROOF_INVALID');
    const head=await api.rpc.chain.getFinalizedHead();
    const at=await api.at(head);
    const capacity=await sdk.readMinerCapacity(api,row.miner,head);
    const tariff=at.consts.computeChannel.unconsentedReservationTariff,maximum=at.consts.computeChannel.maxUnconsentedSessionBlocks;
    if(!capacity?.fits||capacity.rate<=0n||runtime.maxDuration>BigInt(maximum.toString()))throw Error('CAPACITY_UNAVAILABLE');
    const forceMinimum=capacity.rate*runtime.maxDuration*BigInt(tariff.toString());
    const minimum=signed.offer.minEscrow>forceMinimum?signed.offer.minEscrow:forceMinimum;
    const escrow=markupMinimum(minimum);
    return {...row,measuredRoot:u8aToHex(identity.measuredRoot),decodePolicyHash:u8aToHex(identity.decodePolicyHash),minimumRaw:minimum.toString(),offerMinimumRaw:signed.offer.minEscrow.toString(),forceMinimumRaw:forceMinimum.toString(),escrowRaw:escrow.toString(),offerExpiry:signed.offer.expiry.toString(),offerSignature:u8aToHex(signed.minerSignature),enclaveKey:u8aToHex(signed.offer.enclaveKey),verifiedAt:new Date().toISOString(),endpointAuthorization:'signed-enclave-proof-bound-to-miner-signed-offer',opening:'force',rewardEligibility:'UNVERIFIED'};
   }catch(error){const known=new Set(['MODEL_IDENTITY_MISMATCH','NO_VERIFIED_OFFER','ENDPOINT_PROOF_INVALID','CAPACITY_UNAVAILABLE']);emit({event:'candidate-unavailable',miner:row.miner,model:row.model,reason:known.has(error.message)?error.message:'PROVIDER_UNAVAILABLE'});}
  }
  throw Error('NO_VERIFIED_SERVING_MINER');
 }finally{await api.disconnect();}
}
