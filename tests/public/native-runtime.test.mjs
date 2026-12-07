import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeEnvironment } from '../../scripts/serve-native.mjs';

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
