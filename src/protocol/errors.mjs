// Derived from the independently verified BLACKBOX Testnet adapter; standalone copy.
export const WALLET_SAFE_CODES = new Set(['OFFER_EXPIRED_RESELECT','WALLET_OFFER_UNAVAILABLE_RESELECT','OFFER_NONCE_USED_RESELECT','MINER_CAPACITY_FULL_RESELECT','MINER_CAPACITY_UNAVAILABLE_RESELECT','TRANSACTION_FINALIZED_FAILED','RPC_TRANSACTION_REJECTED','TRANSACTION_EXPIRED_UNINCLUDED','WALLET_NOT_CONNECTED', 'WALLET_BUSY', 'WALLET_APPROVAL_CHANGED', 'WALLET_APPROVAL_EXPIRED',
  'WALLET_PREVIEW_EXPIRED', 'WALLET_REQUEST_INVALID', 'WALLET_SIGNATURE_REFUSED', 'WALLET_SIGNATURE_INVALID',
  'WALLET_NETWORK_REFUSED', 'WALLET_RUNTIME_UNSUPPORTED', 'WALLET_BALANCE_LOW', 'WALLET_FEE_TOO_HIGH',
  'WALLET_MINER_NOT_READY', 'WALLET_MINER_PROBE_TIMEOUT', 'WALLET_MINER_PROBE_UNAVAILABLE',
  'WALLET_MODEL_UNAVAILABLE', 'MINER_ENDPOINT_REFUSED', 'MINER_ADDRESS_REFUSED',
  'WALLET_SIGNING_EXPIRED', 'WALLET_RECOVERY_REQUIRED', 'WALLET_NETWORK_UNAVAILABLE',
  'WALLET_ACCOUNT_INVALID', 'WALLET_ACCOUNT_NONCE_CHANGED', 'WALLET_AUTOMATIC_RECOVERY_REFUSED',
  'WALLET_BALANCE_INSUFFICIENT', 'WALLET_CALL_CHANGED', 'WALLET_CHANNEL_REFUNDED', 'WALLET_COMMON_CONTROL_MINER_REFUSED',
  'WALLET_DRAFT_INVALID', 'WALLET_ESCROW_TOO_LOW','WALLET_TOTAL_COST_TOO_HIGH', 'WALLET_EXECUTION_STOPPED', 'WALLET_FEE_ALLOWANCE_EXCEEDED',
  'WALLET_FINALITY_STALE', 'WALLET_INTENT_INVALID', 'WALLET_MINER_CAPACITY_UNAVAILABLE', 'WALLET_MINER_CHALLENGE_MISSING',
  'WALLET_MINER_PATH_REFUSED', 'WALLET_MINER_POST_ALREADY_ATTEMPTED', 'WALLET_PAYLOAD_MISMATCH', 'WALLET_READ_TIMEOUT',
  'WALLET_RUN_ALREADY_ATTEMPTED', 'WALLET_RUNTIME_CHANGED', 'WALLET_SDK_PIN_MISMATCH', 'WALLET_SETTLEMENT_MISMATCH',
  'WALLET_SETTLEMENT_UNKNOWN', 'WALLET_PREPARATION_REFUSED', 'WALLET_EXECUTION_REFUSED', 'WALLET_REQUEST_REFUSED',
  'MINER_DNS_REFUSED', 'MINER_REQUEST_ABORTED', 'MINER_REQUEST_TIMEOUT', 'MINER_REDIRECT_REFUSED', 'MINER_NETWORK_UNAVAILABLE',
  'MINER_RESPONSE_TOO_LARGE', 'MINER_RESPONSE_REFUSED', 'MINER_REQUEST_TOO_LARGE',
  'WALLET_MINER_HTTP_REFUSED', 'WALLET_MINER_OPEN_FAILED', 'WALLET_MINER_ACK_TIMEOUT']);
const safeCodes = WALLET_SAFE_CODES;
const genericFailureCodes = new Set(['WALLET_PREPARATION_REFUSED', 'WALLET_EXECUTION_REFUSED', 'WALLET_REQUEST_REFUSED', 'WALLET_RECOVERY_REQUIRED',
  'WALLET_MINER_OPEN_FAILED', 'WALLET_AUTOMATIC_RECOVERY_REFUSED', 'WALLET_SETTLEMENT_UNKNOWN']);
const ownData = (value, key) => {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch { return undefined; }
};
function minerAckTimedOut(value) {
  if (ownData(value, 'name') !== 'DirectSessionError') return false;
  const diagnostics = ownData(value, 'diagnostics');
  const failure = ownData(diagnostics, 'failure'); const recovery = ownData(diagnostics, 'recovery');
  return ownData(diagnostics, 'version') === 1
    && ownData(failure, 'stage') === 'acknowledgement' && ownData(failure, 'code') === 'ACK_TIMEOUT'
    && ['inspect_finalized', 'expire_force_open', 'timeout', 'force_settle', 'cooperative_settlement'].includes(ownData(recovery, 'stage'))
    && ['FORCE_OPEN_EXPIRED', 'TIMED_OUT_REFUNDED', 'SETTLEMENT_POSTED', 'TRANSACTION_FINALIZED_FAILED',
      'TRANSACTION_UNCONFIRMED', 'RECONCILIATION_UNKNOWN', 'TERMINAL_OUTCOME', 'UNCLASSIFIED'].includes(ownData(recovery, 'code'))
    && ['confirmed', 'rejected', 'unknown'].includes(ownData(recovery, 'outcome'));
}
function minerFailureFields(value, code) {
  if (code === 'WALLET_MINER_OPEN_FAILED') return { minerPhase: 'open' };
  if (code !== 'WALLET_MINER_HTTP_REFUSED') return {};
  const phase = ownData(value, 'minerPhase'); const status = ownData(value, 'minerHttpStatus');
  return ['open', 'turn', 'ack', 'checkpoint', 'close'].includes(phase) && Number.isInteger(status) && status >= 400 && status <= 599
    ? { minerPhase: phase, minerHttpStatus: status } : {};
}

// Only known public codes escape SDK wrappers. Never inspect getters, stacks or raw diagnostic text.
export function classifyWalletFailure(error, fallback = 'WALLET_EXECUTION_REFUSED') {
  const stack = [{ value: error, depth: 0 }]; const seen = new Set(); let generic;
  for (let count = 0; stack.length && count < 12; count++) {
    const { value, depth } = stack.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    const message=ownData(value,'message');
    if(typeof message==='string'&&message.startsWith('no live signed offer matches the miner, model, escrow and duration;'))return {code:'WALLET_OFFER_UNAVAILABLE_RESELECT'};
    if (minerAckTimedOut(value)) return { code: 'WALLET_MINER_ACK_TIMEOUT' };
    for (const key of ['code', 'message']) {
      const code = ownData(value, key);
      if (typeof code !== 'string' || !safeCodes.has(code)) continue;
      const minimum = code === 'WALLET_ESCROW_TOO_LOW' ? ownData(value, 'minimumEscrowRaw') : undefined;
      const fee = code === 'WALLET_FEE_ALLOWANCE_EXCEEDED' ? ownData(value, 'feeEstimateRaw') : undefined;
      const rpcReason=code==='RPC_TRANSACTION_REJECTED'?ownData(value,'rpcReason'):undefined;
      const rpcErrorCode=code==='RPC_TRANSACTION_REJECTED'?ownData(value,'rpcErrorCode'):undefined;
      const rpcFields=['BAD_SIGNATURE','STALE_NONCE','FUTURE_NONCE','PAYMENT','UNKNOWN_VALIDITY','BANNED','PRIORITY_TOO_LOW','POOL_FULL','DROPPED','INVALID'].includes(rpcReason)
        &&[1010,1011,1012,1014,1015,1016,1017,1018].includes(rpcErrorCode)?{rpcReason,rpcErrorCode}:{};
      const result = { code, ...rpcFields, ...minerFailureFields(value, code), ...(typeof minimum === 'string' && /^[1-9][0-9]{0,39}$/.test(minimum) ? { minimumEscrowRaw: minimum } : {}),
        ...(typeof fee === 'string' && /^[1-9][0-9]{0,39}$/.test(fee) ? { feeEstimateRaw: fee } : {}) };
      if (!genericFailureCodes.has(code)) return result;
      generic ??= result;
    }
    if (depth >= 4) continue;
    const errors = ownData(value, 'errors');
    let aggregate = false; try { aggregate = Array.isArray(errors); } catch { /* Revoked proxies are not diagnostic data. */ }
    if (aggregate) {
      const length = ownData(errors, 'length');
      for (let index = Math.min(Number.isSafeInteger(length) ? length : 0, 4) - 1; index >= 0; index--) {
        stack.push({ value: ownData(errors, String(index)), depth: depth + 1 });
      }
    }
    stack.push({ value: ownData(value, 'cause'), depth: depth + 1 });
  }
  return generic ?? { code: safeCodes.has(fallback) ? fallback : 'WALLET_EXECUTION_REFUSED' };
}
