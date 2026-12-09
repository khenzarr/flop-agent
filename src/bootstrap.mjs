export function bootstrapPhase({config,records,address,spendableRaw}){
 const p=config.bootstrap;if(!p?.enabled)return 'preferred';
 const mine=records.filter(r=>r.paymentAddress===address);
 const starter=mine.filter(r=>r.candidate?.routingPhase==='bootstrap');
 if(starter.some(r=>r.status==='COMPLETE'&&r.settlementVerification==='FINALIZED_EXACT'))return BigInt(spendableRaw)>=BigInt(p.preferredBalanceRaw)?'preferred':'wait-refill';
 if(starter.some(r=>['UNKNOWN','RUNNING','SIGNING','VERIFIED_PAYMENT_PENDING'].includes(r.status)&&r.journal?.some(j=>['chain-submit','miner-post'].includes(j.kind))))return 'bootstrap-pending';
 return BigInt(spendableRaw)>=BigInt(p.preferredBalanceRaw)?'preferred':'bootstrap';
}
export function bootstrapDiscoveryConfig(config){
 const p=config.bootstrap;return {...config,directoryFile:p.directoryFile,modelPreference:p.modelPreference,discoveryCandidatesPerRound:p.discoveryCandidatesPerRound??100,channelDurationSeconds:p.channelDurationSeconds??config.channelDurationSeconds,paymentFloorRaw:p.minimumEscrowRaw,maximumMinimumRaw:p.maximumMinimumRaw};
}
