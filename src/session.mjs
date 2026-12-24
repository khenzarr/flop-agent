import { blake2AsU8a, decodeAddress, signatureVerify } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import { TESTNET_GENESIS } from './protocol/constants.mjs';

/** In-process external-signer bridge; the unlocked wallet never leaves this closure. */
export function createHeadlessSigner(api, pair, {maxTipRaw=0n} = {}) {
  return async payload => {
    if (!pair || pair.isLocked) throw new Error('WALLET_LOCKED');
    let addressMatches = false;
    try { addressMatches = Buffer.from(decodeAddress(payload.address)).equals(Buffer.from(decodeAddress(pair.address))); } catch {}
    if (!addressMatches || payload.genesisHash?.toLowerCase() !== TESTNET_GENESIS || payload.version !== 4
      || (BigInt(payload.tip ?? -1) < 0n || BigInt(payload.tip ?? -1) > BigInt(maxTipRaw)) || BigInt(payload.transactionVersion ?? -1) !== 2n
      || typeof payload.method !== 'string' || !/^0x[0-9a-f]+$/i.test(payload.method)) throw new Error('WALLET_PAYLOAD_MISMATCH');
    const encoded = api.registry.createType('ExtrinsicPayload', payload, { version: payload.version }).toU8a({ method: true });
    const signingBytes = encoded.length > 256 ? blake2AsU8a(encoded, 256) : encoded;
    const signature = u8aToHex(pair.sign(signingBytes, { withType: true }));
    if (!signatureVerify(signingBytes, signature, pair.address).isValid) throw new Error('WALLET_SIGNATURE_INVALID');
    return { id: payload.id ?? 0, signature };
  };
}
