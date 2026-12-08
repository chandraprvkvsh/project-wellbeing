import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectText, scanRepository } from '../../scripts/setup/secret-scan.mjs';
const root = path.resolve(import.meta.dirname, '../..');
test('credential scanning emits location and category only, including mixed synthetic and unknown tokens', () => {
  const token = 'sk-' + 'UnknownCredentialValue0123456789';
  const fake = 'sk-proj-' + 'abcdefghijklmnopqrstuvwxyz0123456789';
  const result = inspectText(`${fake} ${token}\nplain text\nBearer synthetic-literal-credential`, ['synthetic-literal-credential']);
  assert.deepEqual(result, [{ line: 1, category: 'provider-token' }, { line: 3, category: 'configured-credential' }]);
  assert.ok(!JSON.stringify(result).includes(token));
});
test('scanner checks untracked files in fresh history and literal keys without disclosing them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-scan-'));
  execFileSync('git', ['init', '-q', dir]);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\n');
  const key = 'synthetic-literal-' + 'credential-value';
  fs.writeFileSync(path.join(dir, '.env'), `REMOTE_API_KEY=${key}\n`);
  fs.writeFileSync(path.join(dir, 'example.txt'), key);
  const results = scanRepository(dir);
  assert.deepEqual(results, [{ path: 'example.txt', line: 1, category: 'configured-credential' }]);
  assert.ok(!JSON.stringify(results).includes(key));
});
test('runtime, exports, secrets and knowledge uploads remain ignored while context remains includable', () => {
  const ignored = ['data/context/private.md', 'data/exports/backup.zip', 'data/config/provider.json', 'data/uploads/private.pdf', 'knowledge/sources/upload.txt', '.env', '.env.local', '.secure-vault/ciphertext', 'node_modules/example'];
  const actual = execFileSync('git', ['check-ignore', '--stdin'], { cwd: root, input: ignored.join('\n') + '\n', encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(actual, ignored);
  // A running native app legitimately has ignored logs/data. Inspect the Git
  // manifest, never private working-directory contents or an empty-checkout assumption.
  const tracked = execFileSync('git', ['ls-files', '-z', '--', 'data'], { cwd: root, encoding: 'utf8' })
    .split('\0').filter(Boolean);
  assert.ok(tracked.length > 0);
  for (const file of tracked) assert.match(file, /^data\/[^/]+\/\.gitkeep$/);
});
test('startup cannot download or seed knowledge', () => {
  const entrypoint = fs.readFileSync(path.join(root, 'docker/entrypoint.sh'), 'utf8');
  assert.ok(!entrypoint.includes('ingest --seed')); assert.ok(!entrypoint.includes('ollama pull'));
});

test('scanner audits its own path and does not leak an ignored environment-only credential', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-selfscan-'));
  execFileSync('git', ['init', '-q', dir]);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\n');
  const token = 'sk-' + 'UnknownSelfScanCredential0123456789';
  fs.writeFileSync(path.join(dir, '.env'), `REMOTE_API_KEY=${token}\n`);
  assert.deepEqual(scanRepository(dir), []);
  fs.mkdirSync(path.join(dir, 'scripts/setup'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts/setup/secret-scan.mjs'), token);
  const result = scanRepository(dir);
  assert.equal(result[0].path, 'scripts/setup/secret-scan.mjs');
  assert.ok(!JSON.stringify(result).includes(token));
});

// Classification is exact: a different token next to a known synthetic fixture still fails.
test('known invalid/logging fixtures do not exempt an unknown token on their line', () => {
  const known = ['sk-' + 'invalid-key-for-hardening-test-' + '0000000000000000', 'sk-' + 'test-LOGSECRET-' + '0123456789abcdefghijklmnop'];
  for (const fixture of known) {
    assert.deepEqual(inspectText(fixture), []);
    assert.deepEqual(inspectText(fixture + ' sk-' + 'UnknownCredentialValue0123456789'), [{line: 1, category: 'provider-token'}]);
  }
});
