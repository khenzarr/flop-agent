import {randomInt,randomUUID} from 'node:crypto';
const canonical=v=>JSON.stringify(v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,JSON.parse(canonical(v[k]))])):Array.isArray(v)?v.map(x=>JSON.parse(canonical(x))):v);
export function randomTask({category=randomInt(6)}={}){
 const id=randomUUID(),rows=[],maxTokens=700;let kind,question,result;
 if(category===0){
  kind='ledger-reconciliation';const totals=Array(8).fill(0),counts=Array(8).fill(0);
  for(let i=0;i<180;i++){const department=randomInt(8),amountCents=randomInt(100,90000),direction=randomInt(3)?'credit':'debit';rows.push({id:i+1,department,amountCents,direction});totals[department]+=direction==='credit'?amountCents:-amountCents;counts[department]++;}
  result={netCents:totals,entryCounts:counts};question='Reconcile this synthetic multi-department ledger using exact integer cents and debit signs. Compute netCents and entryCounts arrays for departments 0 through 7. Include a worked reconciliation for each department and cross-check that counts sum to the number of entries. Explain the audit checks you applied';
 }else if(category===1){
  kind='dependency-critical-path';const finish=[];
  for(let i=0;i<32;i++){const duration=randomInt(2,45),dependencies=[...new Set(Array.from({length:i?randomInt(1,4):0},()=>randomInt(i)))].sort((a,b)=>a-b);rows.push({id:i,duration,dependencies});finish[i]=duration+Math.max(0,...dependencies.map(j=>finish[j]));}
  result={earliestFinish:finish,makespan:Math.max(...finish)};question='Analyze this build dependency DAG with unlimited parallel workers. Compute earliestFinish for every task in id order and the total makespan. Explain the critical path, the recurrence, the topological ordering, and why shared dependencies must not be double-counted. Give a feasible schedule and validation checks';
 }else if(category===2){
  kind='resource-optimization';const capacity=randomInt(80,121),dp=Array(capacity+1).fill(0);
  for(let i=0;i<30;i++){const cost=randomInt(3,30),value=randomInt(10,180);rows.push({id:i,cost,value});for(let c=capacity;c>=cost;c--)dp[c]=Math.max(dp[c],dp[c-cost]+value);}
  result={capacity,optimalValue:dp[capacity]};question=`Solve a 0/1 resource allocation problem with capacity ${capacity}. Each item can be selected at most once. Return capacity and optimalValue. Explain a dynamic programming solution, reconstruct an optimal set of item IDs, show its cost and value totals, compare against value-per-cost greedy, and describe edge-case tests`;
 }else if(category===3){
  kind='incident-analysis';const counts=Array(6).fill(0),errorCounts=Array(6).fill(0),latencySums=Array(6).fill(0);
  for(let i=0;i<180;i++){const service=randomInt(6),latencyMs=randomInt(5,1900),status=randomInt(5)?200:503;rows.push({requestId:i,service,latencyMs,status});counts[service]++;latencySums[service]+=latencyMs;if(status===503)errorCounts[service]++;}
  result={counts,errorCounts,latencySums};question='Analyze these synthetic service incident records. Compute counts, errorCounts for HTTP 503, and latencySums for services 0 through 5. Identify the worst services by error rate and mean latency, distinguishing correlation from root cause. Propose concrete diagnostics, mitigations, and a validation plan with measurable success criteria';
 }else if(category===4){
  kind='inventory-forecast';const stock=Array.from({length:12},()=>randomInt(100,500)),initial=[...stock];
  for(let i=0;i<160;i++){const sku=randomInt(12),units=randomInt(1,18),action=randomInt(3)?'ship':'receive';rows.push({sequence:i,sku,units,action});stock[sku]+=action==='ship'?-units:units;}
  result={endingStock:stock,reorderSkus:stock.flatMap((n,i)=>n<120?[i]:[])};question=`Audit this synthetic warehouse event stream with initial stock ${JSON.stringify(initial)}. Compute endingStock for SKUs 0 through 11 and sorted reorderSkus with ending stock strictly below 120. Show conservation checks, identify data quality risks, and design an idempotent event-processing implementation and a test plan`;
 }else{
  kind='reliability-design';const services=Array.from({length:24},(_,id)=>({id,requests:randomInt(5000,20000),failures:randomInt(0,80),capacityPerWorker:randomInt(80,200)}));rows.push(...services);
  result={minimumWorkers:services.map(s=>Math.ceil(s.requests/s.capacityPerWorker)),totalRequests:services.reduce((n,s)=>n+s.requests,0)};question='Prepare a capacity and reliability design review for this synthetic workload. For each service compute minimumWorkers to handle the entire request batch in one interval, ignoring failures for capacity. Compute totalRequests. Then design a queue, retry policy with idempotency, backpressure, failure isolation, observability, and rollout tests. Explain trade-offs and show examples of state transitions';
 }
 const prompt=`You are solving a reproducible engineering benchmark using synthetic public data. Perform the actual calculations rather than repeating the input. ${question}. Return a JSON object with exactly two keys: result and analysis. result must have the requested fields and numerical values; analysis must explain the method, worked checks, and conclusions in approximately 120 to 220 words. Use no tools or network access. Do not include the input dataset in the output.\n\nDataset\n${JSON.stringify(rows)}\n\n/no_think`;
 return {id,kind,prompt,maxTokens,expected:JSON.stringify(result),assessmentMode:'result-json',workloadVersion:2,inputRows:rows.length};
}
export function assessOutput(task,reply){
 if(typeof reply!=='string')return {format:'unverified',correct:false};
 const text=reply.trim();let correct=text===task.expected;
 if(task.assessmentMode==='result-json'){
  try{const got=JSON.parse(text.replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,''));correct=canonical(got.result)===canonical(JSON.parse(task.expected))&&typeof got.analysis==='string'&&got.analysis.trim().length>0;}catch{correct=false;}
 }else if(task.kind==='sorting'||task.kind==='structured-extraction'){try{const got=JSON.parse(text),want=JSON.parse(task.expected);correct=task.kind==='sorting'?JSON.stringify(got)===JSON.stringify(want):got.product===want.product&&got.quantity===want.quantity&&Object.keys(got).length===2;}catch{correct=false;}}
 return {format:correct?'exact':'does-not-match',correct};
}
