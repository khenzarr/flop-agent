// Fallback when recent blocks contain no comparable signed openings.
export const INFERENCE_PRIORITY_TIP_RAW = 1_000_000_000_000n;
export function inferencePriorityTip(totalLimitRaw, requestedTipRaw){
  if(totalLimitRaw===undefined)return 0n;
  if(requestedTipRaw!==undefined)return BigInt(requestedTipRaw);
  return BigInt(totalLimitRaw)>INFERENCE_PRIORITY_TIP_RAW?INFERENCE_PRIORITY_TIP_RAW:0n;
}

export const TESTNET_GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
