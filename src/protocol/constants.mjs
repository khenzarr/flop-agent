// 0.000001 FLOP, included in every capped inference quote and signed opening.
export const INFERENCE_PRIORITY_TIP_RAW = 1_000_000_000_000n;
export const inferencePriorityTip = totalLimitRaw => totalLimitRaw !== undefined
  && BigInt(totalLimitRaw) > INFERENCE_PRIORITY_TIP_RAW ? INFERENCE_PRIORITY_TIP_RAW : 0n;

export const TESTNET_GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
