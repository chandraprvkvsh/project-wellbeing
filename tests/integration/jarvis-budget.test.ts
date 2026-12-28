// Jarvis: a caller's own budget for quick mode (`overrides.budget`). Fakes only; no network, no real model.
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { resetEnvCache } from '@/server/config';
import { closePool } from '@/server/db';
import { runChat } from '@/server/orchestrator';
import { updateSettings } from '@/server/settings';
import * as chat from '@/app/api/chat/route';
import * as health from '@/app/api/health/route';
import { ChatRequestSchema } from '@/app/api/chat/schema';
import { effectiveQuickBudget } from '@/server/orchestrator/quick-budget';
import type { ChatRequest } from '@/shared/api';
import type { StreamEvent, StreamRequest } from '@/server/ai/provider';
import { AppError } from '@/server/errors';
import { collect, makeDeps } from '../helpers/chat-fakes';
import { resetPersonalData } from '../helpers/reset';

const fixture = vi.hoisted(() => ({ calls: 0 }));
const url = 'https://example.org/sleep-study';
vi.mock('@/server/tools', async importOriginal => {
  const original = await importOriginal<typeof import('@/server/tools')>();
  return { ...original, executeTool: vi.fn(async (ctx, _call) => {
    fixture.calls++;
    const e = ctx.ledger.add({ id: url, label: '', type: 'WEB', source: { title: 'Sleep study', url }, content: 'A regular wake time helps sleep.', relevance: .9, authority: .9, recency: 1, personalRelevance: 0, confidence: .8 });
    ctx.surfaced.push(e); ctx.hooks.onWebSources([{ url, title: 'Sleep study', cited: true }]);
    return { ok: true, output: '{"as_of":"2026-12-23","partial":false}', summary: 'retrieved' };
  }) };
});

beforeEach(async () => {
  vi.stubEnv('AI_PROVIDER', 'remote'); vi.stubEnv('RESEARCH_MODE', 'tool'); resetEnvCache();
  fixture.calls = 0;
  await resetPersonalData(); await updateSettings({ webSearchEnabled: true, personalContextEnabled: true, memoryEnabled: true, researchDepth: 'auto' });
});
afterEach(async () => { await resetPersonalData(); vi.unstubAllEnvs(); resetEnvCache(); });
afterAll(() => closePool());

const slow = (ms: number) => async function* (req: StreamRequest): AsyncGenerator<StreamEvent> {
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    req.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new AppError('bad_request', 'Request cancelled.')); }, { once: true });
  });
  yield { type: 'text_delta', text: 'late' };
  yield { type: 'completed', text: 'late', usage: {}, model: 'fake' };
};

async function ask(overrides: ChatRequest['overrides'], opts: { streamEvents?: (req: StreamRequest) => AsyncGenerator<StreamEvent> } = {}) {
  const { deps, state } = makeDeps({ analysis: { intent: 'advice', usePersonalContext: true, useKnowledge: false, useWeb: true }, answer: ['Keep a regular wake time [W1].'], streamEvents: opts.streamEvents });
  const provider = deps.ai(); const generate = provider.generateJSON.bind(provider);
  provider.generateJSON = async req => req.schemaName === 'public_research_question'
    ? (state.calls.minimize = (state.calls.minimize ?? 0) + 1, { data: req.schema.parse({ question: 'What helps people wind down before sleep?' }), usage: {}, model: 'fixture' })
    : generate(req);
  const t0 = Date.now();
  const events = await collect(emit => runChat({ message: 'How can I wind down after a long day?', overrides }, emit, new AbortController().signal, 'jarvis-budget-test', deps));
  const text = events.filter(e => e.type === 'delta').map(e => e.type === 'delta' ? e.text : '').join('');
  const modelCalls = (state.calls.generateJSON ?? 0) + (state.calls.minimize ?? 0) + (state.calls.stream ?? 0);
  const error = events.find(e => e.type === 'error');
  return { events, state, text, modelCalls, ms: Date.now() - t0, errorCode: error && error.type === 'error' ? error.code : null };
}

it('maxModelCalls 2: analysis plus one answer pass, no web research for an advice question', async () => {
  const r = await ask({ webSearch: true, quick: true, budget: { maxModelCalls: 2 } });
  expect(r.errorCode).toBeNull();
  expect(r.events.some(e => e.type === 'done')).toBe(true);
  expect(r.modelCalls).toBe(2);
  expect(r.state.calls.generateJSON).toBe(1); expect(r.state.calls.stream).toBe(1);
  expect(fixture.calls).toBe(0);
  expect(r.events.some(e => e.type === 'tool' && e.tool.name === 'research_web')).toBe(false);
  expect(r.state.lastStreamRequest?.tools ?? []).toEqual([]);
});

it('maxModelCalls 1: the analysis is heuristic, the one call is the answer', async () => {
  const r = await ask({ quick: true, budget: { maxModelCalls: 1 } });
  expect(r.errorCode).toBeNull();
  expect(r.state.calls.generateJSON ?? 0).toBe(0); expect(r.state.calls.stream).toBe(1);
});

it('a call that would pass the limit (empty-answer retry) ends with quick_budget_exceeded, never a third call', async () => {
  const empty = async function* (): AsyncGenerator<StreamEvent> { yield { type: 'completed', text: '', usage: {}, model: 'fake' }; };
  const r = await ask({ quick: true, webSearch: false, budget: { maxModelCalls: 2 } }, { streamEvents: empty });
  expect(r.errorCode).toBe('quick_budget_exceeded');
  expect(r.modelCalls).toBe(2);
});

it('without a hint quick mode still caps model calls at QUICK_MAX_MODEL_CALLS', async () => {
  vi.stubEnv('QUICK_MAX_MODEL_CALLS', '2'); resetEnvCache();
  const r = await ask({ webSearch: true, quick: true });
  expect(r.errorCode).toBeNull();
  expect(r.modelCalls).toBe(2); expect(fixture.calls).toBe(0);
});

it('the caller cannot raise the call limit above the configured maximum', async () => {
  vi.stubEnv('QUICK_MAX_MODEL_CALLS', '2'); resetEnvCache();
  const r = await ask({ webSearch: true, quick: true, budget: { maxModelCalls: 6 } });
  expect(r.modelCalls).toBe(2); expect(fixture.calls).toBe(0);
});

it('a budget of 5 or more calls keeps quick research', async () => {
  const r = await ask({ webSearch: true, quick: true, budget: { maxModelCalls: 6 } });
  expect(r.errorCode).toBeNull(); expect(fixture.calls).toBe(1);
});

it('timeMs 2000 with a model that takes 5 s ends with quick_budget_exceeded at about 2 s', async () => {
  const r = await ask({ quick: true, webSearch: false, budget: { timeMs: 2000 } }, { streamEvents: slow(5000) });
  expect(r.errorCode).toBe('quick_budget_exceeded');
  expect(r.ms).toBeGreaterThanOrEqual(1900); expect(r.ms).toBeLessThan(4000);
});

it('the caller cannot raise the time limit above QUICK_BUDGET_MS', async () => {
  vi.stubEnv('QUICK_BUDGET_MS', '1500'); resetEnvCache();
  const r = await ask({ quick: true, webSearch: false, budget: { timeMs: 300000 } }, { streamEvents: slow(5000) });
  expect(r.errorCode).toBe('quick_budget_exceeded');
  expect(r.ms).toBeLessThan(3500);
});

it('answerWords 60 puts the length sentence in the prompt and the token cap on the answer call', async () => {
  const r = await ask({ quick: true, webSearch: false, budget: { answerWords: 60 } });
  expect(r.errorCode).toBeNull();
  expect(r.state.lastInstructions).toContain('Answer in at most 60 words.');
  expect(r.state.lastStreamRequest?.maxOutputTokens).toBe(150);
});

it('budget without quick changes nothing', async () => {
  const r = await ask({ webSearch: true, budget: { maxModelCalls: 1, timeMs: 1000, answerWords: 30 } });
  expect(r.errorCode).toBeNull();
  expect(fixture.calls).toBe(1);
  expect(r.state.lastInstructions).not.toContain('Answer in at most');
  expect(r.state.lastStreamRequest?.maxOutputTokens).toBeUndefined();
  expect(r.state.titleCalls).toBe(1);
});

it('effectiveQuickBudget only lowers and ignores junk that bypassed the route', () => {
  vi.stubEnv('QUICK_BUDGET_MS', '60000'); vi.stubEnv('QUICK_MAX_MODEL_CALLS', '6'); resetEnvCache();
  expect(effectiveQuickBudget()).toEqual({ maxModelCalls: 6, timeMs: 60000, answerWords: null });
  expect(effectiveQuickBudget({ maxModelCalls: 2, timeMs: 25000, answerWords: 150 })).toEqual({ maxModelCalls: 2, timeMs: 25000, answerWords: 150 });
  const junk = { maxModelCalls: Number.NaN, timeMs: Number.POSITIVE_INFINITY, answerWords: -5 } as never;
  expect(effectiveQuickBudget(junk)).toEqual({ maxModelCalls: 6, timeMs: 60000, answerWords: null });
  expect(effectiveQuickBudget({ maxModelCalls: 99, timeMs: 10 ** 9, answerWords: 10 ** 6 } as never)).toEqual({ maxModelCalls: 6, timeMs: 60000, answerWords: 600 });
  expect(effectiveQuickBudget({ maxModelCalls: '1', timeMs: '1000' } as never)).toEqual({ maxModelCalls: 6, timeMs: 60000, answerWords: null });
});

const post = (raw: string) => chat.POST(new NextRequest('http://localhost:3000/api/chat', { method: 'POST', body: raw, headers: { 'content-type': 'application/json' } }));
const withBudget = (budget: string) => `{"message":"hi","overrides":{"quick":true,"budget":${budget}}}`;

it('the route rejects abusive budgets before any work starts', async () => {
  for (const b of [
    '{"maxModelCalls":-1}', '{"maxModelCalls":0}', '{"maxModelCalls":7}', '{"maxModelCalls":2.5}', '{"maxModelCalls":"2"}',
    '{"maxModelCalls":1e400}', '{"timeMs":999}', '{"timeMs":300001}', '{"timeMs":99999999999999999999}', '{"timeMs":"25000"}',
    '{"answerWords":29}', '{"answerWords":601}', '{"answerWords":null}', '{"maxModelCalls":NaN}', '{"maxModelCalls":Infinity}',
    '{"budgetMs":1000}', '{"maxModelCalls":2,"__proto__":{"x":1}}', '[2]', '"2"', '2', 'null', '{"maxModelCalls":{"$gt":0}}',
  ]) {
    const r = await post(withBudget(b));
    expect(r.status, b).toBeGreaterThanOrEqual(400); expect(r.status, b).toBeLessThan(500);
  }
});

it('the schema accepts a valid budget and still rejects unknown override keys', () => {
  const ok = ChatRequestSchema.safeParse({ message: 'hi', overrides: { quick: true, budget: { maxModelCalls: 2, timeMs: 25000, answerWords: 150 } } });
  expect(ok.success).toBe(true);
  expect(ChatRequestSchema.safeParse({ message: 'hi', overrides: { quick: true, budget: {} } }).success).toBe(true);
  expect(ChatRequestSchema.safeParse({ message: 'hi', overrides: { quick: true, turbo: true } }).success).toBe(false);
});

it('/api/health lists chat_budget and still no model names', async () => {
  vi.stubEnv('REMOTE_MODEL', 'secret-model-name-x1'); resetEnvCache();
  const r = await health.GET(new NextRequest('http://localhost:3000/api/health'));
  const raw = await r.text();
  expect(JSON.parse(raw).features).toEqual(['chat_budget']);
  expect(raw).not.toContain('secret-model-name-x1');
});

it('quick mode asks the model the short analysis and keeps every sensitivity, the model\'s and the keyword one', async () => {
  const seen: Array<{ name: string; keys: string[]; instructions: string }> = [];
  const run = async (overrides: ChatRequest['overrides']) => {
    const { deps } = makeDeps({ analysis: { intent: 'advice', domains: ['family'], sensitivities: ['relationships'], usePersonalContext: true }, answer: ['Talk to them tonight.'] });
    const provider = deps.ai(); const generate = provider.generateJSON.bind(provider);
    provider.generateJSON = async req => {
      const r = await generate(req);
      seen.push({ name: req.schemaName, keys: Object.keys(r.data as object).sort(), instructions: req.instructions ?? '' });
      return r;
    };
    const events = await collect(emit => runChat({ message: 'My salary was cut and my wife is upset, what do I say?', overrides }, emit, new AbortController().signal, 'jarvis-quick-analysis', deps));
    const a = events.find(e => e.type === 'analysis');
    return a && a.type === 'analysis' ? a.analysis : null;
  };
  const quick = await run({ quick: true, webSearch: false, rag: false, budget: { maxModelCalls: 2 } });
  expect(seen[0].name).toBe('query_analysis_quick');
  expect(seen[0].keys).toEqual(['correctionLikely', 'domains', 'intent', 'sensitivities', 'usePersonalContext']);
  expect(seen[0].instructions).toContain('When unsure about one, include it');
  expect(quick?.sensitivities).toEqual(expect.arrayContaining(['relationships', 'finance']));
  expect(quick?.domains).toEqual(['family']);
  await run({ webSearch: false, rag: false });
  expect(seen[1].name).toBe('query_analysis');
});
