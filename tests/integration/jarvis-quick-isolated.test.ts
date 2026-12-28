// Jarvis profile: per-request `quick` (voice) mode and `isolated` questions. Fakes only; no network, no real model.
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetEnvCache } from '@/server/config';
import { closePool } from '@/server/db';
import { runChat } from '@/server/orchestrator';
import { updateSettings } from '@/server/settings';
import type { ChatRequest } from '@/shared/api';
import { collect, makeDeps } from '../helpers/chat-fakes';
import { resetPersonalData } from '../helpers/reset';

const fixture = vi.hoisted(() => ({ calls: 0, depth: '', settings: undefined as unknown, delayMs: 0 }));
const url = 'https://example.org/sleep-study';
vi.mock('@/server/tools', async importOriginal => {
  const original = await importOriginal<typeof import('@/server/tools')>();
  return { ...original, executeTool: vi.fn(async (ctx, call) => {
    fixture.calls++; fixture.depth = JSON.parse(call.rawArguments).depth; fixture.settings = ctx.settings;
    if (fixture.delayMs) await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, fixture.delayMs);
      ctx.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
    });
    const e = ctx.ledger.add({ id: url, label: '', type: 'WEB', source: { title: 'Sleep study', url }, content: 'A regular wake time helps sleep.', relevance: .9, authority: .9, recency: 1, personalRelevance: 0, confidence: .8 });
    ctx.surfaced.push(e); ctx.hooks.onWebSources([{ url, title: 'Sleep study', cited: true }]);
    return { ok: true, output: '{"as_of":"2026-12-23","partial":false}', summary: 'retrieved' };
  }) };
});

beforeEach(async () => {
  vi.stubEnv('AI_PROVIDER', 'remote'); vi.stubEnv('RESEARCH_MODE', 'tool'); resetEnvCache();
  Object.assign(fixture, { calls: 0, depth: '', settings: undefined, delayMs: 0 });
  await resetPersonalData(); await updateSettings({ webSearchEnabled: true, personalContextEnabled: true, memoryEnabled: true, researchDepth: 'auto' });
});
afterEach(async () => { await resetPersonalData(); vi.unstubAllEnvs(); resetEnvCache(); });
afterAll(() => closePool());

async function ask(overrides: ChatRequest['overrides'], opts: { answer?: string } = {}) {
  const answer = opts.answer ?? 'Keep a regular wake time [W1].';
  const { deps, state } = makeDeps({ analysis: { intent: 'advice', usePersonalContext: true, useKnowledge: false, useWeb: true }, answer: [answer] });
  const provider = deps.ai(); const generate = provider.generateJSON.bind(provider);
  provider.generateJSON = async req => req.schemaName === 'public_research_question'
    ? (state.calls.minimize = (state.calls.minimize ?? 0) + 1, { data: req.schema.parse({ question: 'What helps people wind down before sleep?' }), usage: {}, model: 'fixture' })
    : generate(req);
  const events = await collect(emit => runChat({ message: 'How can I wind down after a long day?', overrides }, emit, new AbortController().signal, 'jarvis-test', deps));
  const text = events.filter(e => e.type === 'delta').map(e => e.type === 'delta' ? e.text : '').join('');
  return { events, state, text };
}

it('quick mode answers with at most 6 model calls and no title, summary or memory work afterwards', async () => {
  const r = await ask({ webSearch: true, quick: true });
  expect(r.events.some(e => e.type === 'done')).toBe(true);
  expect(r.text).toContain('[W1]');
  // research itself is the mocked tool: quick depth with its own small limits (counted in the unit test: 2 calls)
  expect(fixture.calls).toBe(1); expect(fixture.depth).toBe('quick');
  expect(fixture.settings).toMatchObject({ researchDepth: 'quick', quick: true });
  const modelCalls = (r.state.calls.generateJSON ?? 0) + (r.state.calls.minimize ?? 0) + (r.state.calls.stream ?? 0) + 2;
  expect(modelCalls).toBeLessThanOrEqual(6);
  expect(r.state.titleCalls).toBe(0); expect(r.state.extractCalls).toBe(0); expect(r.state.calls.summaries ?? 0).toBe(0);
  expect(r.state.lastStreamRequest?.tools ?? []).toEqual([]);
});

it('without quick mode the remote profile keeps deep research and the post-answer steps', async () => {
  const r = await ask({ webSearch: true });
  expect(fixture.depth).toBe('deep'); expect(r.state.titleCalls).toBe(1); expect(r.state.extractCalls).toBe(1);
});

it('quick mode has a hard time budget and ends with an error event instead of hanging', async () => {
  vi.stubEnv('QUICK_BUDGET_MS', '1500'); resetEnvCache(); fixture.delayMs = 10_000;
  const t0 = Date.now();
  const r = await ask({ webSearch: true, quick: true });
  expect(Date.now() - t0).toBeLessThan(8000);
  const err = r.events.find(e => e.type === 'error');
  expect(err && err.type === 'error' && err.code).toBe('quick_budget_exceeded');
});

it('an isolated question neither recalls earlier conversations nor proposes memories', async () => {
  const r = await ask({ webSearch: true, isolated: true });
  expect(r.state.calls.convs ?? 0).toBe(0); expect(r.state.extractCalls).toBe(0);
  const plain = await ask({ webSearch: true });
  expect(plain.state.calls.convs).toBe(1);
});

it('CONVERSATION_RECALL_ENABLED=false turns conversation recall off for the whole instance', async () => {
  vi.stubEnv('CONVERSATION_RECALL_ENABLED', 'false'); resetEnvCache();
  const r = await ask({ webSearch: true });
  expect(r.state.calls.convs ?? 0).toBe(0);
});

it('one invented citation label is dropped instead of replacing the whole answer with a source list', async () => {
  const r = await ask({ webSearch: true, quick: true }, { answer: 'Keep a regular wake time [W1]. Dim the lights an hour before bed [W7].' });
  expect(r.text).toContain('Keep a regular wake time [W1].');
  expect(r.text).toContain('Dim the lights an hour before bed.');
  expect(r.text).not.toContain('[W7]');
  expect(r.events.some(e => e.type === 'warning' && e.code === 'citation_removed')).toBe(true);
  expect(r.events.some(e => e.type === 'warning' && e.code === 'research_citations_unverified')).toBe(false);
});
