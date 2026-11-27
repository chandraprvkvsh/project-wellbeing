import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { resetEnvCache } from '@/server/config';
import { RemoteProvider } from '@/server/ai/remote-provider';

let server: http.Server, bodies: any[] = [];
let mode = 'text';
const provider = new RemoteProvider();
beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = ''; req.on('data', chunk => raw += chunk);
    req.on('end', () => {
      const body = JSON.parse(raw); bodies.push(body);
      expect(req.headers.authorization).toBe('Bearer synthetic-provider-credential');
      if (mode === 'overflow') return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'fictional-sensitive-detail' } }));
      if (body.stream && body.tools?.length || body.stream && body.messages.some((m: any) => m.role === 'tool')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunks = bodies.length === 1
          ? [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'calculate', arguments: '{"x":2}' } }] }, finish_reason: 'tool_calls' }]
          : [{ delta: { content: 'Two.' }, finish_reason: 'stop' }];
        for (const choice of chunks) res.write(`data: ${JSON.stringify({ model: 'example-model', choices: [choice] })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      const content = mode === 'json' ? (bodies.length === 1 ? 'malformed' : '{"ok":true}') : 'Fictional reply';
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ model: 'example-model', choices: [{ delta: { content }, finish_reason: null }] })}\n\n`);
        return res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'example-model', choices: [{ message: { content }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  vi.stubEnv('AI_PROVIDER', 'remote'); vi.stubEnv('REMOTE_API_KEY', 'synthetic-provider-credential'); vi.stubEnv('SECURE_MODE', 'false');
  vi.stubEnv('REMOTE_BASE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`); resetEnvCache();
});
beforeEach(() => { bodies = []; mode = 'text'; });
afterAll(async () => { vi.unstubAllEnvs(); resetEnvCache(); await new Promise<void>(resolve => server.close(() => resolve())); });
it('sends compatible model, output cap without optional reasoning fields for text and JSON retry', async () => {
  expect((await provider.generateText({ input: 'hello', reasoningEffort: 'high' })).text).toBe('Fictional reply');
  expect(bodies[0]).toMatchObject({ model: 'example-model', max_tokens: 16384 });
  expect(bodies[0]).not.toHaveProperty('reasoning');
  expect(bodies[0].stream).toBe(true);
  mode = 'json'; bodies = [];
  expect((await provider.generateJSON({ input: 'fixture', schemaName: 'fixture', schema: z.object({ ok: z.boolean() }) })).data.ok).toBe(true);
  expect(bodies).toHaveLength(2);
});
it('streams a real compatible function-call round trip without hosted plugins', async () => {
  const executeTool = vi.fn(async () => ({ ok: true, output: '2' }));
  const events = [];
  for await (const event of provider.stream({ input: [{ role: 'user', content: 'calculate' }], webSearch: true, tools: [{ name: 'calculate', description: 'fixture', parameters: {} }], executeTool })) events.push(event);
  expect(executeTool).toHaveBeenCalledOnce(); expect(events.at(-1)).toMatchObject({ type: 'completed', text: 'Two.' });
  expect(bodies[1].messages.at(-1)).toMatchObject({ role: 'tool', content: '2' });
  expect(bodies[0]).not.toHaveProperty('plugins');
});
it('preserves a sanitized context-overflow code for automatic compaction', async () => {
  mode = 'overflow';
  await expect(provider.generateText({ input: 'fictional too-long context' })).rejects.toMatchObject({ code: 'ai_context_too_long', message: expect.not.stringContaining('fictional-sensitive') });
});
it('cancels a queued request promptly and never submits it after its deadline', async () => {
  const queued = new RemoteProvider();
  let release!: (value: any) => void;
  const create = vi.fn(() => new Promise(resolve => { release = resolve; }));
  const client = vi.spyOn(queued as any, 'client').mockReturnValue({ chat: { completions: { create } } });
  const first = queued.generateText({ input: 'holds the inference slot' });
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  const controller = new AbortController();
  const second = queued.generateText({ input: 'expired queued request', signal: controller.signal });
  controller.abort();
  const result = await Promise.race([second.then(() => 'unexpected', () => 'cancelled'), new Promise(resolve => setTimeout(() => resolve('hung'), 100))]);
  expect(result).toBe('cancelled');
  release((async function* () { yield { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }; })());
  await first; await new Promise(resolve => setTimeout(resolve, 10));
  expect(create).toHaveBeenCalledOnce(); client.mockRestore();
});
it('uses specific schema diagnostics to repair structured output without echoing the failed response', async () => {
 const adapter=new RemoteProvider();const inputs: string[]=[];
 const text=vi.spyOn(adapter,'generateText').mockImplementation(async req=>{
  inputs.push(req.instructions??'');
  return {text:inputs.length===1 ? '{"domain":"preferences","private_note":"fictional response-only marker"}' : (req.instructions?.includes('domain')&&req.instructions.includes('Invalid option')?' {"domain":"habits"}':'{"domain":"preferences"}'),usage:{},model:'fake'};
 });
 const result=await adapter.generateJSON({input:'fixture',schemaName:'domain_test',schema:z.object({domain:z.enum(['habits','career'])})});
 expect(result.data.domain).toBe('habits');expect(inputs[1]).not.toContain('fictional response-only marker');text.mockRestore();
});
