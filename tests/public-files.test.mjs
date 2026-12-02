import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const git=args=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
test('wallet exports and private runtime data stay outside the public repository',()=>{
 const privatePaths=['flopvalidator.json','another-wallet-export.json','did-key.json','.local/vault/wallet.json','.local/runs/private.json','.env','backup.key','secrets/file.json'];
 for(const path of privatePaths) assert.equal(git(['check-ignore','--',path]),path);
 const tracked=git(['ls-files']).split(/\r?\n/);
 assert.ok(!tracked.some(path=>path==='flopvalidator.json'||path.startsWith('.local/')||path.startsWith('secrets/')));
 assert.ok(tracked.includes('config.json')&&tracked.includes('package.json'));
});
