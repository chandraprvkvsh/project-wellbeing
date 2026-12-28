import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Sessions, validPassword, passwordRecord, verifyPassword, allowedHost, sameOrigin, sessionToken, sessionCookieName } from '../../docker/secure/auth.mjs';
test('named instances do not overwrite or accept another localhost instance session', () => {
  const a = sessionCookieName('personal'), b = sessionCookieName('career');
  assert.notEqual(a, b);
  const cookies = `${a}=one; ${b}=two; pw_session=legacy`;
  assert.equal(sessionToken(cookies, a), 'one'); assert.equal(sessionToken(cookies, b), 'two');
  assert.equal(sessionToken(`${b}=two`, a), '');
  assert.throws(() => sessionCookieName('bad; Path=/'));
});
test('password verifier is salted, rejects wrong passwords and malformed records', async () => {
  const password = 'fictional-vault-test-password';
  const record = await passwordRecord(password);
  assert.notEqual((await passwordRecord(password)).hash, record.hash);
  assert.equal(await verifyPassword(password, record), true);
  assert.equal(await verifyPassword('wrong-password-long', record), false);
  assert.equal(await verifyPassword(password, { hash: 'x', salt: 'y' }), false);
  assert.equal(JSON.stringify(record).includes(password), false);
});
test('password inputs do not allow pipe-delimiter/newline confusion', () => {
  for (const bad of ['', 'short', 'A'.repeat(257), 'password-long\nother', 'password-long\0other', null]) assert.equal(validPassword(bad), false);
});
test('opaque sessions expire on idle/absolute timeout and lock revokes them', () => {
  let now = 0; const s = new Sessions({ idleMs: 10, absoluteMs: 25, now: () => now });
  const token = s.issue(); assert.equal(s.check(token), true);
  assert.equal(s.check('a'.repeat(64)), false); assert.equal(s.check('invalid'), false);
  now = 9; assert.equal(s.check(token), true); now = 18; assert.equal(s.check(token), true);
  now = 25; assert.equal(s.check(token), false);
  const other = s.issue(); now = 36; assert.equal(s.check(other), false);
  const third = s.issue(); s.clear(); assert.equal(s.check(third), false);
});
test('localhost is not authentication: enforce host, origin and single cookie parsing', () => {
  for (const host of ['attacker.com', 'localhost.attacker.com', '127.0.0.1@evil.com', '', undefined]) assert.equal(allowedHost(host), false);
  for (const host of ['localhost:3010', '127.0.0.1:3010', '[::1]:3010']) assert.equal(allowedHost(host), true);
  assert.equal(sameOrigin({ headers: { host: 'localhost:3010', origin: 'http://evil.com' } }), false);
  assert.equal(sameOrigin({ headers: { host: 'localhost:3010' } }), false);
  assert.equal(sameOrigin({ headers: { host: 'localhost:3010', origin: 'http://localhost:3010' } }), true);
  assert.equal(sessionToken('pw_session=a; pw_session=b'), '');
});
test('password JSON preserves UTF-8 split across transport chunks and bounds bytes', async () => {
  const { Readable } = await import('node:stream');
  const { readPasswordBody } = await import('../../docker/secure/auth.mjs');
  const password = 'Fictional-🔒-कुंजी-password';
  const bytes = Buffer.from(JSON.stringify({ password }));
  const req = Readable.from([...bytes].map(b => Buffer.from([b]))); req.headers = { 'content-type': 'application/json' };
  assert.equal((await readPasswordBody(req)).password, password);
  const huge = Readable.from([Buffer.alloc(4097)]); huge.headers = { 'content-type': 'application/json' };
  await assert.rejects(readPasswordBody(huge));
});
test('session status polling cannot keep an unattended vault unlocked', () => {
  let now = 0; const s = new Sessions({ idleMs: 10, now: () => now });
  const token = s.issue(); now = 9; assert.equal(s.check(token, false), true);
  now = 10; assert.equal(s.check(token, false), false);
});
