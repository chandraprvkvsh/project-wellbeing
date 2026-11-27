import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConnection, createRelay } from '../../docker/secure/remote-relay.mjs';
const secret = 'synthetic-relay-credential';
const text = `REMOTE_BASE_URL=https://inference.example/vendor/v1\nREMOTE_API_KEY=${secret}`;
test('secure hosted connection requires an explicit HTTPS operator endpoint and private credential', () => {
  assert.deepEqual(parseConnection(text), { baseURL: 'https://inference.example/vendor/v1', apiKey: secret });
  for (const url of ['http://inference.example/v1', 'https://u:p@inference.example/v1', 'https://inference.example/v1?q=1', 'https://inference.example/other']) {
    assert.throws(() => parseConnection(`REMOTE_BASE_URL=${url}\nREMOTE_API_KEY=${secret}`));
  }
  assert.throws(() => parseConnection(text + '\nREMOTE_API_KEY=another'));
  assert.throws(() => createRelay(() => parseConnection(text)));
});
test('secure relay pins destination/model, bounds output, strips hosted plugins and does not forward client auth', async () => {
  const calls = [];
  const relay = createRelay(() => parseConnection(text), async (url, init) => {
    calls.push({url, init});
    return new Response(JSON.stringify({ choices: [{ message: {content: 'synthetic reply'} }] }), { headers: {'content-type':'application/json'} });
  }, { model: 'synthetic-model', maxOutputTokens: 512 });
  await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${relay.address().port}`;
  try {
    const response = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer attacker-value'}, body: JSON.stringify({model:'synthetic-model', messages:[{role:'user', content:'fixture'}], max_tokens:99999, plugins:[{id:'web'}]}) });
    assert.equal(response.status,200); await response.text();
    assert.equal(calls[0].url, 'https://inference.example/vendor/v1/chat/completions');
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${secret}`);
    assert.equal(calls[0].init.redirect,'error');
    const sent = JSON.parse(calls[0].init.body);
    assert.equal(sent.max_tokens,512); assert.ok(!('plugins' in sent));
    const bad = await fetch(base + '/v1/chat/completions',{method:'POST',body:JSON.stringify({model:'other-model',messages:[]})});
    assert.equal(bad.status,400); assert.equal(calls.length,1);
    const forbidden = await fetch(base + '/arbitrary?destination=https://attacker.example');
    assert.equal(forbidden.status,403); assert.equal(calls.length,1);
  } finally { await new Promise(resolve => relay.close(resolve)); }
});
test('secure relay masks upstream errors instead of reflecting prompts or credentials', async () => {
  const relay = createRelay(() => parseConnection(text), async () => new Response(JSON.stringify({error:{message:secret}}),{status:401}),{model:'synthetic-model'});
  await new Promise(resolve => relay.listen(0,'127.0.0.1',resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${relay.address().port}/v1/models`);
    assert.equal(response.status,401); assert.ok(!(await response.text()).includes(secret));
  } finally {await new Promise(resolve => relay.close(resolve));}
});
