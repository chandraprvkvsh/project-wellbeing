import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadNativeFiles, nativeEnvironment } from '../../scripts/serve-native.mjs';

test('native startup preserves production env precedence and literal values on every OS', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pw native env '));
  const before = process.env.PW_NATIVE_FIXTURE;
  try {
    for (const [name, value] of [['.env', 'base'], ['.env.production', 'production'],
      ['.env.local', 'local'], ['.env.production.local', 'highest-$(literal)']]) {
      fs.writeFileSync(path.join(fixture, name), `PW_NATIVE_FIXTURE=${value}\n`);
    }
    delete process.env.PW_NATIVE_FIXTURE;
    loadNativeFiles(fixture);
    assert.equal(process.env.PW_NATIVE_FIXTURE, 'highest-$(literal)');
    process.env.PW_NATIVE_FIXTURE = 'process-wins';
    loadNativeFiles(fixture);
    assert.equal(process.env.PW_NATIVE_FIXTURE, 'process-wins');
  } finally {
    if (before === undefined) delete process.env.PW_NATIVE_FIXTURE;
    else process.env.PW_NATIVE_FIXTURE = before;
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('native env preflight rejects symlinks before loading any file', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pw native link '));
  try {
    fs.writeFileSync(path.join(fixture, '.env.production.local'), 'PW_NATIVE_PREFLIGHT=must-not-load\n');
    fs.symlinkSync(path.join(fixture, 'missing'), path.join(fixture, '.env'));
    assert.throws(() => loadNativeFiles(fixture), /symlink/);
    assert.equal(process.env.PW_NATIVE_PREFLIGHT, undefined);
  } finally {
    delete process.env.PW_NATIVE_PREFLIGHT;
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('native runtime uses loopback database/search and safely encodes the database password', () => {
  const source = { PW_DB_PASSWORD: 'fixture@:/ value', APP_PORT: '3000' };
  const result = nativeEnvironment(source);
  const url = new URL(result.DATABASE_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '5433');
  assert.equal(decodeURIComponent(url.password), source.PW_DB_PASSWORD);
  assert.equal(result.SEARXNG_URL, 'http://127.0.0.1:8888');
  assert.equal(source.DATABASE_URL, undefined);
});

test('explicit database and search settings are preserved', () => {
  const source = { DATABASE_URL: 'postgres://fixture@127.0.0.1:5434/other', SEARXNG_URL: 'http://127.0.0.1:8889' };
  const result = nativeEnvironment(source);
  assert.equal(result.DATABASE_URL, source.DATABASE_URL);
  assert.equal(result.SEARXNG_URL, source.SEARXNG_URL);
});

test('missing database credentials and invalid ports fail without printing secret values', () => {
  assert.throws(() => nativeEnvironment({}), /PW_DB_PASSWORD/);
  for (const port of ['0', '65536', 'bad', '3.5']) {
    assert.throws(() => nativeEnvironment({ PW_DB_PASSWORD: 'fixture-secret', APP_PORT: port }), /APP_PORT/);
  }
});
