import { computeChannel } from '@flop-labs/sdk';
import { u8aToHex } from '@polkadot/util';

function qwenArch(dModel, dFfn, nHeads, nLayer, tiedEmbeddings) {
  return {
    dModel, dFfn, nHeads, nLayer, tiedEmbeddings,
    nKvHeads: 8n, dHead: 128n, nVocab: 151936n, nExperts: 1n, nActiveExperts: 1n, gatedMlp: true,
  };
}

export const QWEN_32B = 'qwen/qwen3-32b-fp8';
export const QWEN_32B_CONTEXT = 16384;
// Public catalog hint. Discovery still checks the registry, signed offer and endpoint proof.
export const QWEN_32B_DIRECTORY_HINT = {
  modelHash: '0x68ea6d37ba07a5725bd9ec63053ea7b3cca2a224282b816b66fd43e73696bd8e',
  precision: 2,
};

// Published Qwen3 model configs. Check the registry commitment before using a profile.
const profiles = new Map([
  [QWEN_32B, qwenArch(5120n, 25600n, 64n, 64n, false)],
  ['qwen/qwen3-4b', qwenArch(2560n, 9728n, 32n, 36n, true)],
  ['qwen/qwen3-8b', qwenArch(4096n, 12288n, 32n, 36n, false)],
  ['qwen/qwen3-14b', qwenArch(5120n, 17408n, 40n, 40n, false)],
]);

export async function benchmarkWorkBound(at, identity, task) {
  const arch = profiles.get(identity.requestedSlug);
  if (!arch) throw Error('BENCHMARK_MODEL_ARCH_UNVERIFIED');
  const commitment = await at.query.modelRegistry.modelArchHashes(identity.modelHash);
  if (!commitment.isSome || commitment.unwrap().toHex().toLowerCase() !== u8aToHex(computeChannel.archHash(arch))) {
    throw Error('BENCHMARK_MODEL_ARCH_UNVERIFIED');
  }

  // Qwen's byte-level tokenizer uses at most one token per ASCII byte, plus
  // template tokens. Reserve 512 tokens for the chat framing.
  const promptBound = Buffer.byteLength(task.prompt) + 512;
  const context = identity.requestedSlug === QWEN_32B ? QWEN_32B_CONTEXT : 32768;
  if (promptBound + task.maxTokens > context) throw Error('BENCHMARK_CONTEXT_TOO_LARGE');
  return computeChannel.measuredGn(arch, BigInt(promptBound), BigInt(task.maxTokens));
}

export async function benchmarkCalibration(at, miner, block) {
  const calibration = await at.query.hwCalibration.benchmarkBurstCaps(miner);
  if (!calibration.isSome) return 0n;
  const { acceptedAt, capGflopsPerSec } = calibration.unwrap();
  const lease = BigInt(at.consts.hwCalibration.calibrationLeaseBlocks.toString());
  if (block >= BigInt(acceptedAt.toString()) + lease) return 0n;
  return BigInt(capGflopsPerSec.toString());
}

export function benchmarkFits(calibration, duration, workBound) {
  // Leave a quarter of the signed channel lifetime for close and finality.
  return workBound <= calibration * (duration * 3n / 4n);
}
