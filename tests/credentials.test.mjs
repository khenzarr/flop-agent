import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { loadWallet, readWalletAddress, validateKeystore } from '../src/credentials.mjs';

await cryptoWaitReady();
test('encrypted wallet imports and reloads without exposing the password', async () => {
  const root = await mkdtemp(join(tmpdir(), 'flopagent-vault-'));
  const password = 'synthetic-test-password-729';
  const source = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromSeed(new Uint8Array(32).fill(83));
  const json = source.toJson(password);
  try {
    const imported = await validateKeystore(json, password);
    assert.equal(imported.address, source.address);
    await mkdir(join(root, '.local', 'vault'), { recursive: true });
    await writeFile(join(root, '.local', 'vault', 'wallet.json'), JSON.stringify(json));
    const pair = await loadWallet(root, { walletPassword: password });
    assert.equal(pair.address, source.address);
    assert.equal(pair.isLocked, false);
    assert.equal(await readWalletAddress(root), source.address);
    await assert.rejects(loadWallet(root, { walletPassword: 'wrong-password' }), error => {
      assert.equal(error.message, 'WALLET_UNLOCK_FAILED');
      assert.doesNotMatch(error.message, /wrong-password|synthetic-test/);
      return true;
    });
    pair.lock(); imported.lock();
  } finally { source.lock(); await rm(root, { recursive: true, force: true }); }
});
test('plaintext and malformed key files are rejected', async () => {
  await assert.rejects(validateKeystore({ encoded: 'plaintext', address: 'fake', encoding: { type: ['none'] } }, 'pw'), /ENCRYPTED_POLKADOT_KEYSTORE_REQUIRED/);
  await assert.rejects(loadWallet(join(tmpdir(), 'missing-flopagent-vault-729'), {}), /WALLET_NOT_IMPORTED/);
});
