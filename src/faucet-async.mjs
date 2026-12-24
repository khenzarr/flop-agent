import {d10AgentClaimMessage,D10_FAUCET_GENESIS_HASH} from '@flop-labs/sdk';
const origin='https://faucet.flop.network',path='/v1/testnet/agent-claims';
const receiptOK=x=>typeof x==='string'&&x.length>0&&x.length<=8192&&!/[\x00-\x20\x7f]/.test(x);
export async function claimAsyncAgentFunds(address,config){
 const fetcher=config.fetcher??fetch;
 const request=async(url,options={})=>{const response=await fetcher(url,{...options,redirect:'error',signal:config.signal?AbortSignal.any([config.signal,AbortSignal.timeout(config.timeout??30000)]):AbortSignal.timeout(config.timeout??30000)});const text=await response.text();if(Buffer.byteLength(text)>65536)throw Error('FAUCET_RESPONSE_INVALID');let body;try{body=JSON.parse(text);}catch{if(response.ok)throw Error('FAUCET_RESPONSE_INVALID');body={reason:response.status>=500?'service_unavailable':'invalid_response'};}return {response,body};};
 try{
  let response,body;
  if(receiptOK(config.receipt))({response,body}=await request(origin+path+'/status',{headers:{Authorization:'Bearer '+config.receipt}}));
  else{
   const {body:chain}=await request(origin+'/chain');
   if(chain.network!=='testnet'||chain.genesisHash?.toLowerCase()!==D10_FAUCET_GENESIS_HASH)return {outcome:'unavailable',reason:'identity_unverified'};
   const signature=await config.sign(new TextEncoder().encode(d10AgentClaimMessage(address,config.nonce)));
   ({response,body}=await request(origin+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({address,nonce:config.nonce,signature,...(chain.asyncClaims===true?{async:true}:{})})}));
  }
  const retry=response.headers.get('retry-after');
  const headerRetry=/^\d+$/.test(retry??'')?Number(retry):Number.isFinite(Date.parse(retry??''))?Math.max(0,Math.ceil((Date.parse(retry)-Date.now())/1000)):undefined;
  const retryAfterSeconds=Math.max(headerRetry??0,Number.isFinite(body.retryAfterSeconds)?body.retryAfterSeconds:0);
  const meta={status:response.status,...(retryAfterSeconds?{retryAfterSeconds}:{})};
  if(response.status===202&&body.status==='pending'){
   const receipt=body.receipt??config.receipt;if(!receiptOK(receipt))return {outcome:'unknown',...meta};
   await config.saveReceipt(receipt);return {outcome:'unknown',reason:'claim_pending',...meta};
  }
  if(response.ok&&body.success===true&&['included','finalized'].includes(body.status)&&/^0x[0-9a-f]{64}$/i.test(body.txHash??'')&&Number.isSafeInteger(body.amount)&&body.amount>0)return {success:true,outcome:'accepted',transferStatus:body.status,txHash:body.txHash,amount:body.amount,...meta};
  const reason=body.reason,definitive=['faucet_busy','signing_held','transfer_failed','transfer_preparation_failed'].includes(reason);
  const ambiguous=response.status>=500&&!definitive||response.status===408||response.ok;
  return {outcome:ambiguous?'unknown':'refused',reason,action:body.action,queue:body.queue,...meta,...(typeof body.details?.nextEligibleAt==='string'?{nextEligibleAt:body.details.nextEligibleAt}:{}),...(typeof body.details?.nextFreeAt==='string'?{nextFreeAt:body.details.nextFreeAt}:{})};
 }catch{return {outcome:'unknown'};}
}
