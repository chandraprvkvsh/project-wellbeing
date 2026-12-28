import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('build CPU limits are explicit and identical on every OS; defaults stay with Next', () => {
  const cwd = fileURLToPath(new URL('../../', import.meta.url));
  for (const [limit, expected] of [[undefined, null], ['2', 2], ['8', 8]]) {
    const env = { ...process.env };
    if (limit === undefined) delete env.PW_BUILD_CPUS;
    else env.PW_BUILD_CPUS = limit;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      "const loaded = await import('./next.config.ts'); const cfg = loaded.default?.default ?? loaded.default; console.log(JSON.stringify(cfg.experimental?.cpus ?? null));"],
    { cwd, env, encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout.trim()), expected);
  }
});

test('invalid build CPU limits fail before a build starts', () => {
  for (const limit of ['0', '-1', '2.5', 'bad', '65']) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      "await import('./next.config.ts');"], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)), env: { ...process.env, PW_BUILD_CPUS: limit },
      encoding: 'utf8', timeout: 10_000,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PW_BUILD_CPUS/);
  }
});
