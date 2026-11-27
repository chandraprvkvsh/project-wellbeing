import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { beforeAll, afterAll, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { env, resetEnvCache } from '@/server/config';
import { OllamaProvider, localModel, localOllamaUrl } from '@/server/ai/ollama-provider';
let server: http.Server, bodies: any[] = [];
let respond: (res: http.ServerResponse, body: any) => void;
const provider = new OllamaProvider();
const answer = (res: http.ServerResponse, content = 'ok', extra = {}) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'test:tiny', done: true, message: { content, ...extra }, prompt_eval_count: 10, eval_count: 3 }));
beforeAll(async () => {
  server = http.createServer((req, res) => { let raw = ''; req.on('data', c => raw += c); req.on('end', () => { const body = JSON.parse(raw || '{}'); bodies.push(body); respond(res, body); }); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  vi.stubEnv('AI_PROVIDER', 'ollama'); vi.stubEnv('OLLAMA_MODEL', 'test:tiny');
  vi.stubEnv('OLLAMA_BASE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`); resetEnvCache();
});
beforeEach(() => { bodies = []; respond = res => answer(res); });
afterAll(async () => { vi.unstubAllEnvs(); resetEnvCache(); await new Promise<void>(r => server.close(() => r())); });
it('uses only native local API, bounded context and no credentials', async () => {
  const r = await provider.generateText({ input: 'hello' }); expect(r.text).toBe('ok');
  expect(bodies[0]).toMatchObject({ model: 'test:tiny', think: false, stream: false, options: { num_ctx: 4096 } });
  for (const k of ['plugins', 'api_key', 'reasoning']) expect(bodies[0]).not.toHaveProperty(k);
});
it('reserves output and framing space before sending a near-full request', async () => {
  vi.stubEnv('OLLAMA_NUM_CTX', '65536'); resetEnvCache();
  try {
    await expect(provider.generateText({ input: 'x'.repeat(190000), maxOutputTokens: 2048 })).rejects.toMatchObject({ code: 'ai_context_too_long' });
    expect(bodies).toHaveLength(0);
  } finally { vi.stubEnv('OLLAMA_NUM_CTX','4096'); resetEnvCache(); }
});
it('preserves the small-profile career prompt with real skills and offered tool schemas', async () => {
  const {composeInstructions}=await import('@/server/orchestrator/compose');
  const {heuristicAnalysis}=await import('@/server/orchestrator/analyzer');
  const {defaultSettings}=await import('@/server/settings'); const {toolSpecs}=await import('@/server/tools');
  const tools=toolSpecs(undefined,{web:true});
  const instructions=await composeInstructions({settings:defaultSettings(),analysis:heuristicAnalysis('Help me decide about my career'),evidenceBlock:'',webEnabled:false,toolNames:tools.map(t=>t.name)});
  for await(const _ of provider.stream({instructions,input:[{role:'user',content:'Help me decide about my career'}],tools})) { /* real HTTP fixture */ }
  expect(bodies).toHaveLength(1);
});
it('forces JSON schema and retries invalid output without echoing it', async () => {
  respond = res => answer(res, bodies.length === 1 ? '{"x":42}' : '{"x":"yes"}');
  expect((await provider.generateJSON({ input: 'extract', schema: z.object({ x: z.string() }), schemaName: 'x' })).data).toEqual({ x: 'yes' });
  expect(bodies).toHaveLength(2); expect(bodies[0].format.properties.x.type).toBe('string');
  expect(JSON.stringify(bodies[1])).not.toContain('"x":42');
});
it('executes declared tools, rejects invented tools, and relays bounded results', async () => {
  respond = res => bodies.length === 1 ? answer(res, '', { tool_calls: [{ function: { name: 'calculate', arguments: { expression: '5/12' } } }, { function: { name: 'shell', arguments: { cmd: 'bad' } } }] }) : answer(res, '0.4167');
  const executeTool = vi.fn(async () => ({ ok: true, output: '0.4167' }));
  const events = [];
  for await (const ev of provider.stream({ input: [{ role: 'user', content: 'calculate' }], tools: [{ name: 'calculate', description: 'math', parameters: {} }], executeTool })) events.push(ev);
  expect(executeTool).toHaveBeenCalledTimes(1); expect(events.at(-1)).toMatchObject({ type: 'completed', text: '0.4167' });
  expect(bodies[1].messages.at(-1)).toMatchObject({ role: 'tool', tool_name: 'shell', content: expect.stringContaining('Unknown tool') });
});
it('fails closed for cloud tags/endpoints, oversize prompts and incomplete replies', async () => {
  expect(() => localModel('model:cloud')).toThrow(); expect(() => localModel('remote/model')).toThrow();
  const old = env().OLLAMA_BASE_URL; vi.stubEnv('OLLAMA_BASE_URL', 'https://evil.example'); resetEnvCache();
  expect(() => localOllamaUrl()).toThrow(); vi.stubEnv('OLLAMA_BASE_URL', old); resetEnvCache();
  await expect(provider.generateText({ input: 'x'.repeat(100000) })).rejects.toMatchObject({ code: 'ai_context_too_long' });
  respond = res => res.writeHead(200).end('{"done":false,"message":{"content":"private"}}');
  await expect(provider.generateText({ input: 'x' })).rejects.toMatchObject({ code: 'ai_unavailable', message: expect.not.stringContaining('private') });
});
it('never enables embeddings in local mode', async () => {
  const { embeddingsEnabled, aiConfigured } = await import('@/server/ai/config');
  expect(embeddingsEnabled()).toBe(false); expect(aiConfigured()).toBe(true);
});
it('blocks plaintext exports in the application itself, not just the proxy', async () => {
  vi.stubEnv('SECURE_MODE', 'true'); resetEnvCache();
  const { GET } = await import('@/app/api/export/route');
  const { NextRequest } = await import('next/server');
  const r = await GET(new NextRequest('http://localhost:3010/api/export'), { params: Promise.resolve({}) });
  expect(r.status).toBe(403);
  vi.stubEnv('SECURE_MODE', 'false'); resetEnvCache();
});
it('rejects off-topic search snippets instead of treating them as current evidence', async () => {
  vi.stubEnv('SEARXNG_URL', env().OLLAMA_BASE_URL); resetEnvCache();
  respond = res => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results: [
    { url: 'https://example.org/grammar', title: 'Do versus does', content: 'English grammar and verbs.' },
    { url: 'https://example.org/habit', title: 'Habit formation research', content: 'Repetition of walking in a stable context supports a habit.' },
  ] }));
  const r = await provider.searchWeb({ query: 'walking habit repetition research' });
  expect(r.sources).toHaveLength(1); expect(r.sources[0].url).toContain('/habit');
});
it('retries once with a narrower query when engines return only off-topic results', async () => {
  vi.stubEnv('SEARXNG_URL', env().OLLAMA_BASE_URL); resetEnvCache();
  respond = res => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results: bodies.length === 1 ? [{ url:'https://example.org/grammar',title:'Scientific definition',content:'A dictionary.' }] : [{ url:'https://example.org/habits',title:'Walking habits and repetition',content:'Research on habit formation.' }] }));
  const r=await provider.searchWeb({query:'scientific evidence repetition forming walking habits'});
  expect(r.sources).toHaveLength(1);expect(r.queriesRun).toHaveLength(2);expect(bodies).toHaveLength(2);
});

it('delivers streamed UTF-8 text before generation completes and preserves usage', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  respond = res => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    const line = Buffer.from(JSON.stringify({ message: { content: 'Café ' }, done: false }) + '\n');
    const split = line.indexOf(Buffer.from('é')) + 1;
    res.write(line.subarray(0, split)); res.write(line.subarray(split));
    void pending.then(() => res.end(JSON.stringify({ model: 'test:tiny', message: { content: 'ready' }, done: true, prompt_eval_count: 12, eval_count: 4 }) + '\n'));
  };
  const iterator = provider.stream({ input: [{ role: 'user', content: 'hello' }] });
  try {
    const first = await Promise.race([iterator.next(), new Promise<never>((_, reject) => setTimeout(() => reject(Error('Text was buffered until completion')), 1000))]);
    expect(first.value).toEqual({ type: 'text_delta', text: 'Café ' });
    expect(bodies[0].stream).toBe(true);
    finish();
    const rest = []; for await (const event of iterator) rest.push(event);
    expect(rest.at(-1)).toMatchObject({ type: 'completed', text: 'Café ready', usage: { inputTokens: 12, outputTokens: 4 } });
  } finally { finish(); await iterator.return(undefined); }
});
