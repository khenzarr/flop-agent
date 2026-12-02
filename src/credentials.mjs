import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto';

const failure = code => Object.assign(new Error(code), { code });
function encryptedJson(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.encoded !== 'string' || typeof value.address !== 'string'
    || !Array.isArray(value.encoding?.type) || !value.encoding.type.includes('xsalsa20-poly1305')) {
    throw failure('ENCRYPTED_POLKADOT_KEYSTORE_REQUIRED');
  }
  return value;
}
export async function validateKeystore(keystore, password) {
  encryptedJson(keystore);
  if (typeof password !== 'string' || !password) throw failure('WALLET_PASSWORD_REQUIRED');
  await cryptoWaitReady();
  try {
    const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
    const pair = keyring.addFromJson(keystore);
    pair.decodePkcs8(password);
    if (pair.isLocked || decodeAddress(pair.address).length !== 32) throw failure('WALLET_IMPORT_INVALID');
    return pair;
  } catch {
    throw failure('WALLET_UNLOCK_FAILED');
  }
}
async function walletJson(root) {
  try {
    const raw = await readFile(resolve(root, '.local', 'vault', 'wallet.json'), 'utf8');
    return encryptedJson(JSON.parse(raw));
  } catch (error) {
    if (error?.code === 'ENCRYPTED_POLKADOT_KEYSTORE_REQUIRED') throw error;
    throw failure('WALLET_NOT_IMPORTED');
  }
}
export async function loadWallet(root, secrets = {}) {
  return validateKeystore(await walletJson(root), secrets.walletPassword);
}
export async function readWalletAddress(root) {
  await cryptoWaitReady();
  try {
    const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
    return keyring.addFromJson(await walletJson(root)).address;
  } catch (error) {
    if (error?.code === 'WALLET_NOT_IMPORTED') throw error;
    throw failure('WALLET_IMPORT_INVALID');
  }
}
async function main() {
  if (process.argv[2] !== 'validate-import') throw failure('CREDENTIAL_COMMAND_INVALID');
  let body = '';
  for await (const chunk of process.stdin) {
    body += chunk;
    if (body.length > 2 * 1024 * 1024) throw failure('WALLET_IMPORT_INVALID');
  }
  let request;
  try { request = JSON.parse(body.replace(/^\uFEFF/, '')); }
  catch { throw failure('WALLET_IMPORT_INVALID'); }
  const pair = await validateKeystore(request.keystore, request.walletPassword);
  process.stdout.write(pair.address + '\n');
  pair.lock();
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    process.stderr.write((['WALLET_UNLOCK_FAILED', 'WALLET_PASSWORD_REQUIRED', 'ENCRYPTED_POLKADOT_KEYSTORE_REQUIRED',
      'CREDENTIAL_COMMAND_INVALID'].includes(error?.code) ? error.code : 'WALLET_IMPORT_INVALID') + '\n');
    process.exitCode = 1;
  });
}
