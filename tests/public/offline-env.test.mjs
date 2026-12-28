import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

test('offline setup ignores private env files; explicit live setup can still load them', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-offline-env-'));
  try {
    fs.mkdirSync(path.join(fixture, 'tests'));
    fs.writeFileSync(path.join(fixture, '.env'), 'PW_FIXTURE_SENTINEL=from-dot-env\n');
    const setup = path.join(fixture, 'tests', 'setup.ts');
    fs.copyFileSync(fileURLToPath(new URL('../setup.ts', import.meta.url)), setup);
    const probe = path.join(fixture, 'probe.mjs');
    fs.writeFileSync(probe, `await import(${JSON.stringify(pathToFileURL(setup).href)});\n`
      + `console.log(JSON.stringify({loaded:process.env.PW_FIXTURE_SENTINEL === 'from-dot-env'}));\n`);
    for (const offline of ['1', '0']) {
      const env = { ...process.env, PW_OFFLINE_TESTS: offline, TMPDIR: path.join(fixture, 'tmp'),
        OPENAI_API_KEY: '', PW_TEST_DB: 'wellbeing_test_env_fixture' };
      delete env.PW_FIXTURE_SENTINEL;
      const result = spawnSync(process.execPath, ['--import', 'tsx', probe], {
        env, encoding: 'utf8', timeout: 10_000,
        cwd: fileURLToPath(new URL('../../', import.meta.url)),
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout.trim()).loaded, offline !== '1');
    }
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
