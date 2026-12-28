// Jarvis (unencrypted, always-on) profile: the model relay may reach a LAN model over plain HTTP only when the
// operator opts in, and only for a private IPv4 literal. Fictional addresses and keys only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConnection } from '../../docker/secure/remote-relay.mjs';

const conn = (url) => `REMOTE_BASE_URL=${url}\nREMOTE_API_KEY=fictional-key-only\n`;

test('plain HTTP to a private LAN address needs the explicit opt-in', () => {
  assert.throws(() => parseConnection(conn('http://192.168.50.7:8080/v1')));
  const c = parseConnection(conn('http://192.168.50.7:8080/v1'), { allowPrivateHttp: true });
  assert.equal(c.baseURL, 'http://192.168.50.7:8080/v1');
  assert.equal(parseConnection(conn('http://10.1.2.3/v1'), { allowPrivateHttp: true }).baseURL, 'http://10.1.2.3/v1');
  assert.equal(parseConnection(conn('http://172.20.0.9:9000/v1/'), { allowPrivateHttp: true }).baseURL, 'http://172.20.0.9:9000/v1');
});

test('the opt-in never allows public, loopback, link-local, named or malformed HTTP endpoints', () => {
  for (const url of [
    'http://8.8.8.8/v1',
    'http://127.0.0.1:8080/v1',
    'http://169.254.169.254/v1',
    'http://172.32.0.1/v1',
    'http://model.example.com/v1',
    'http://192.168.50.7:8080/v2',
    'http://user:pw@192.168.50.7/v1',
    'http://192.168.50.7/v1?x=1',
    'http://[fd00::1]/v1',
  ]) assert.throws(() => parseConnection(conn(url), { allowPrivateHttp: true }), url);
});

test('HTTPS endpoints behave as before, with or without the opt-in', () => {
  for (const opt of [{}, { allowPrivateHttp: true }])
    assert.equal(parseConnection(conn('https://fixture.trycloudflare.com/v1'), opt).baseURL, 'https://fixture.trycloudflare.com/v1');
});
