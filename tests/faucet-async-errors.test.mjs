import {test} from 'node:test';
import assert from 'node:assert/strict';
import {claimAsyncAgentFunds} from '../src/faucet-async.mjs';
test('an HTML gateway failure preserves status and backoff without replaying a claim',async()=>{
 let requests=0;
 const result=await claimAsyncAgentFunds('fixture',{receipt:'fixture-receipt',fetcher:async(url,options)=>{requests++;assert.ok(url.endsWith('/status'));assert.equal(options.method,undefined);return new Response('<html>gateway failure</html>',{status:502,headers:{'retry-after':'60'}});},sign:()=>assert.fail('no new signature'),saveReceipt:()=>assert.fail('retain existing receipt')});
 assert.equal(result.outcome,'unknown');assert.equal(result.status,502);assert.equal(result.reason,'service_unavailable');assert.equal(result.retryAfterSeconds,60);assert.equal(requests,1);
});
