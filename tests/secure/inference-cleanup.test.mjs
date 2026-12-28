import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unloadInference } from '../../docker/secure/inference.mjs';

test('requires positive unload acknowledgment and empty model list', async () => {
  const calls = []; let reads = 0;
  const fetcher = async (url, opts) => {
    calls.push([url, opts]);
    return new Response(JSON.stringify(url.endsWith('/api/ps') ? { models: reads++ === 0 ? [{ name: 'fixture' }] : [] } : { done: true }));
  };
  await unloadInference('http://ollama:11434', fetcher);
  assert.equal(calls.length, 3); assert.equal(JSON.parse(calls[1][1].body).keep_alive, 0);
});
test('unavailable service, failed unload and retained models never report cleanup success', async () => {
  for (const fetcher of [async () => { throw Error('offline'); }, async () => new Response('{}', { status: 500 }), async url => new Response(JSON.stringify(url.endsWith('/api/ps') ? { models: [{ name: 'fixture' }] } : { done: true }))]) {
    await assert.rejects(unloadInference('http://ollama:11434', fetcher, { wait: async () => {} }));
  }
});

test('acknowledged unload can become visible in inventory asynchronously, within a bounded wait', async () => {
  let inventories = 0, waits = 0;
  await unloadInference('http://ollama:11434', async url => new Response(JSON.stringify(
    url.endsWith('/api/ps') ? { models: ++inventories < 4 ? [{ name: 'fixture' }] : [] } : { done: true }
  )), { wait: async () => { waits++; } });
  assert.equal(inventories, 4); assert.equal(waits, 2);
});
