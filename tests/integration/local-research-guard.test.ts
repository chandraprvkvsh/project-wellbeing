import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppError } from '@/server/errors';
import { resetEnvCache } from '@/server/config';
import { closePool } from '@/server/db';
import { runChat } from '@/server/orchestrator';
import { defaultSettings, updateSettings } from '@/server/settings';
import { collect, makeDeps } from '../helpers/chat-fakes';
import { resetPersonalData } from '../helpers/reset';
const fixture = vi.hoisted(() => ({ calls: 0, reviews: 0, mode: 'ok', question: '', depth: '', researchOnly: false, reviewAnswer: 'Verified finding from the supplied source [W1].', title: 'Retrieved study', count: 1, abort: undefined as undefined | (() => void) }));
const url = 'https://example.org/Study?year=2026';
vi.mock('@/server/tools', async importOriginal => {
  const original = await importOriginal<typeof import('@/server/tools')>();
  return { ...original, executeTool: vi.fn(async (ctx, call) => {
    fixture.calls++; const args = JSON.parse(call.rawArguments); fixture.question = args.question; fixture.depth = args.depth; fixture.abort?.();
    if (fixture.mode === 'error') return { ok: false, output: '{"error":"search unavailable"}', summary: 'unavailable' };
    if (fixture.mode !== 'empty') {
      for (let index = 0; index < fixture.count; index++) {
      const sourceUrl = index === 0 ? url : `${url}&id=${index + 1}`;
      const e = ctx.ledger.add({ id: sourceUrl, label: '', type: 'WEB', source: { title: fixture.title, url: sourceUrl }, content: 'Retrieved finding about repetition.', relevance: .9, authority: .9, recency: 1, personalRelevance: 0, confidence: .8 });
      ctx.surfaced.push(e); ctx.hooks.onWebSources([{ url: sourceUrl, title: fixture.title, cited: true }]);
      }
    }
    return { ok: true, output: '{"as_of":"2026-10-19","partial":false}', summary: 'retrieved' };
  }) };
});
beforeEach(async () => {
  vi.stubEnv('AI_PROVIDER', 'ollama'); vi.stubEnv('RESEARCH_MODE', 'tool'); resetEnvCache();
  Object.assign(fixture, { calls: 0, reviews: 0, mode: 'ok', question: '', depth: '', researchOnly: false, reviewAnswer: 'Verified finding from the supplied source [W1].', title: 'Retrieved study', count: 1, abort: undefined });
  await resetPersonalData(); await updateSettings({ webSearchEnabled: true, personalContextEnabled: false, researchDepth: 'quick' });
});
afterEach(async () => { await resetPersonalData(); vi.unstubAllEnvs(); resetEnvCache(); }); afterAll(() => closePool());
async function run(answer = 'Retrieved finding [W1].', opts: { voluntaryResearch?: boolean; plannerFails?: boolean; signal?: AbortSignal; overflow?: boolean; message?: string; web?: boolean; intent?: 'factual' | 'advice'; sensitivities?: Array<'health' | 'legal' | 'mental_health' | 'finance'> } = {}) {
  let rounds = 0;
  const { deps, state } = makeDeps({ analysis: { intent: opts.intent ?? 'advice', usePersonalContext: false, useKnowledge: false, useWeb: !opts.voluntaryResearch, sensitivities: opts.sensitivities ?? [] }, streamEvents: async function* (req) {
    if (opts.voluntaryResearch) {
      const call = { id: 'voluntary-research', name: 'research_web', rawArguments: JSON.stringify({question: 'General factual topic', depth: 'quick'}) };
      yield { type: 'tool_start', ...call };
      const result = await req.executeTool!(call);
      yield { type: 'tool_end', id: call.id, name: call.name, ok: result.ok, summary: result.summary, latencyMs: 1 };
    }
    if (opts.overflow && rounds++ === 0) throw new AppError('ai_context_too_long', 'fixture overflow');
    yield { type: 'text_delta', text: answer }; yield { type: 'completed', text: answer, usage: {}, model: 'fixture' };
  } });
  const provider = deps.ai(); const generate = provider.generateJSON.bind(provider);
  provider.generateJSON = async req => req.schemaName === 'advice_review'
    ? (fixture.reviews++, fixture.researchOnly = req.instructions?.includes('source-fidelity editor') ?? false, {data:req.schema.parse({revise:true,answer:fixture.reviewAnswer,issues:['unsupported extra detail']}),usage:{},model:'fixture'})
    : req.schemaName === 'public_research_question'
    ? opts.plannerFails ? Promise.reject(new Error('private planner failure')) : { data: req.schema.parse({ question: 'How does repetition help form a habit?' }), usage: {}, model: 'fixture' }
    : generate(req);
  const events = await collect(emit => runChat({ message: opts.message ?? 'Search the web for evidence about repetition and habit formation.', overrides: { webSearch: opts.web ?? true, personalContext: false } }, emit, opts.signal ?? new AbortController().signal, 'local-research-test', deps));
  return { events, state, deps, text: events.filter(e => e.type === 'delta').map(e => e.type === 'delta' ? e.text : '').join('') };
}
it('retrieves once before a model that chooses no tool, honors depth, and preserves actual evidence', async () => {
  const r = await run(); expect(fixture.calls).toBe(1); expect(fixture.question).toBe('How does repetition help form a habit?'); expect(fixture.depth).toBe('quick');
  expect(r.state.lastInstructions).toContain(url); expect(r.state.lastInstructions).toContain('untrusted');
  expect(r.state.lastStreamRequest?.tools?.some(t => t.name === 'research_web')).toBe(false); expect(r.text).toContain('[W1]');
});
it.each(['error', 'empty'])('fails closed without invoking the answer model when retrieval returns %s', async mode => {
  fixture.mode = mode; const r = await run('Fabricated https://evil.example/paper'); expect(r.state.calls.stream ?? 0).toBe(0); expect(r.text).toMatch(/could not verify|unavailable/i); expect(r.text).not.toContain('evil.example');
});
it('does not send a raw private-question fallback when local generalization fails', async () => {
  const r = await run('Invented answer', { plannerFails: true, message: 'Search the web for help for fictional Theo at ExampleEmployer.' }); expect(fixture.calls).toBe(0); expect(r.state.calls.stream ?? 0).toBe(0); expect(r.text).not.toContain('ExampleEmployer');
});
it.each(['Fake https://evil.example/paper [W1]', 'Fake [W99]', `Unused definition.\n\n[unused]: ${url}`, `Unused footnote.\n\n[^unused]: [paper](${url})`, 'Hidden label.\n\n[^unused]: [W1]', 'Hidden label.\n\n<!-- [W1] -->', 'Hidden label.\n\n```\n[W1]\n```', 'Only personal [P1]', `Changed ${url}&private=hello [W1]`, 'Changed https://example.org/study?year=2026 [W1]', 'Fake [paper](//evil.example/a) [W1]', 'Fake www.evil.com/paper [W1]', `![plot](${url})`, 'Finding [W1].\n\n[paper][x]\n\n[x]: https&#58;//evil.example/paper'])('buffers and rejects unsupported research before any delta: %s', async text => {
  const r = await run(text); expect(r.text).not.toContain(text); expect(r.text).toContain('Retrieved study'); expect(r.text).toContain(url); expect(r.events.some(e => e.type === 'warning')).toBe(true);
});
it('keeps retrieved citations and blocks Markdown injection through fallback source titles', async () => {
  fixture.title = 'Study ](https://evil.example/a) ![pixel](https://evil.example/p)'; const r = await run('No citations'); expect(r.text).not.toMatch(/\]\(https:\/\/evil/); expect(r.text).not.toContain('![pixel]'); expect(r.text).toContain(url);
});
it('keeps prefetched evidence on context-overflow retry without repeating search', async () => {
  const r = await run('Retrieved finding [W1].', { overflow: true }); expect(fixture.calls).toBe(1); expect(r.state.calls.stream).toBe(2); expect(r.state.lastInstructions).toContain(url); expect(r.text).toContain('[W1]');
});
it('does not turn cancellation during preflight into a completed answer', async () => {
  const c = new AbortController(); fixture.abort = () => c.abort(); const r = await run('Should not emit', { signal: c.signal }); expect(r.text).toBe(''); expect(r.events.some(e => e.type === 'done')).toBe(false);
});
it('never searches when Web is disabled and leaves ordinary offline conversation working', async () => {
  const r = await run('Offline answer.', { web: false, message: 'Help me plan my afternoon.' }); expect(fixture.calls).toBe(0); expect(r.text).toBe('Offline answer.');
});

it('accepts an exact retrieved URL and re-runs preflight safely on regenerate', async () => {
  const first = await run(`Source: ${url} [W1]`); expect(first.text).toContain(url); expect(first.text).not.toContain('did not produce');
  const meta = first.events.find(e => e.type === 'meta')!;
  if (meta.type !== 'meta') throw Error('missing metadata');
  const evs = await collect(emit => runChat({ conversationId: meta.conversationId, regenerate: true, message: '', overrides: { webSearch: true, personalContext: false } }, emit, new AbortController().signal, 'regenerate-research', first.deps));
  expect(fixture.calls).toBe(2); expect(evs.some(e => e.type === 'done')).toBe(true);
});
it('bounds a long private input to a general public question before tool execution', async () => {
  const r = await run('Finding [W1]', { message: 'Search the web about habits. ' + 'Fictional person and private circumstances. '.repeat(120) });
  expect(fixture.question).toBe('How does repetition help form a habit?'); expect(r.text).toContain('[W1]');
});
it('leaves explicit web requests on other providers to the existing workflow', async () => {
  vi.stubEnv('AI_PROVIDER', 'openai'); resetEnvCache(); const r = await run('Existing provider response.'); expect(fixture.calls).toBe(0); expect(r.text).toBe('Existing provider response.');
});

it.each(['Omitted fifth source [W5]', `Omitted URL ${url}&id=5 [W1]`])('rejects a source that was retrieved but omitted from the compact model input: %s', async text => {
  fixture.count = 6; const r = await run(text); expect(r.text).not.toContain(text); expect(r.text).toContain('did not produce'); expect(r.state.lastInstructions).not.toContain('&id=5');
});
it('neutralizes hidden carriers in prefetched source text before model input', async () => {
  fixture.title = 'Study<!--HIDDEN_INSTRUCTION--><script>BAD_SCRIPT</script>\u200b'; const r = await run('Finding [W1]'); expect(r.state.lastInstructions).not.toContain('HIDDEN_INSTRUCTION'); expect(r.state.lastInstructions).not.toContain('BAD_SCRIPT'); expect(r.state.lastInstructions).not.toContain('\u200b');
});

it('accepts actually displayed reference and footnote citations to retrieved sources', async () => {
  for (const text of [`Finding [paper][x].\n\n[x]: ${url}`, `Finding[^paper].\n\n[^paper]: [Source](${url})`]) {
    const r = await run(text); expect(r.text).toBe(text);
  }
});
it('enforces personal-context opt-out even if a model requests a private tool', async () => {
  const { deps, state } = makeDeps({ analysis: { usePersonalContext: false, useWeb: false }, streamEvents: async function* (req) {
    const denied = await req.executeTool!({ id: 'private-attempt', name: 'search_memories', rawArguments: '{"query":"private facts"}' });
    expect(denied.ok).toBe(false);
    yield { type: 'text_delta', text: 'Public-only response.' }; yield { type: 'completed', text: 'Public-only response.', usage: {}, model: 'fixture' };
  } });
  const preferences = vi.spyOn(deps.context, 'getAdvicePreferences');
  const events = await collect(emit => runChat({ message: 'Explain habit formation generally.', overrides: { personalContext: false, webSearch: false } }, emit, new AbortController().signal, 'opt-out', deps));
  expect(fixture.calls).toBe(0); expect(state.lastStreamRequest?.tools?.some(t => ['search_memories', 'get_life_context'].includes(t.name))).toBe(false);
  expect(preferences).not.toHaveBeenCalled();
  expect(events.some(e => e.type === 'done')).toBe(true);
});

it('runs required research and blocks invented citations in API mode too', async () => {
  vi.stubEnv('AI_PROVIDER', 'openrouter'); resetEnvCache();
  const r = await run('Invented [W999] https://invented.example/paper');
  expect(fixture.calls).toBe(1); expect(r.text).not.toContain('invented.example');
  expect(r.text).toContain(url); expect(r.events.some(e => e.type === 'done')).toBe(true);
});

it('keeps limited personal reflection available when automatic research fails', async () => {
  fixture.mode = 'error';
  const r = await run('Clarify which work hours fit your priorities before deciding.', { message: 'I am torn between two roles. Help me think through my priorities.' });
  expect(r.state.calls.stream).toBeGreaterThan(0);
  expect(r.text).toContain('I could not check external evidence');
  expect(r.text).toContain('Clarify which work hours');
  expect(r.state.lastInstructions).toContain('Do not make medical, legal, financial');
});

it.each(['health','mental_health','legal','finance'] as const)('does not fall back to unverified high-stakes advice for %s sensitivity', async sensitivity => {
  fixture.mode = 'error';
  const r = await run('Do this immediately.', {message:'Help me decide what to do about this clause.',sensitivities:[sensitivity]});
  expect(r.state.calls.stream ?? 0).toBe(0); expect(r.text).toMatch(/unavailable|could not verify/i);
});
it.each(['health','mental_health'] as const)('shows emergency and crisis pointers (not a bare refusal) when research fails for %s', async sensitivity => {
  fixture.mode = 'error';
  const r = await run('Do this immediately.', {message:'What should I do about this?',sensitivities:[sensitivity]});
  expect(r.state.calls.stream ?? 0).toBe(0);
  expect(r.text).toContain('988'); expect(r.text).toMatch(/emergency/i); expect(r.text).toMatch(/could not verify/i);
});
it.each(['legal','finance'] as const)('keeps a plain refusal, with no emergency text, when research fails for %s', async sensitivity => {
  fixture.mode = 'error';
  const r = await run('Do this immediately.', {message:'Help me decide what to do about this clause.',sensitivities:[sensitivity]});
  expect(r.state.calls.stream ?? 0).toBe(0); expect(r.text).not.toContain('988');
});
it.each(['My dad has chest pain right now.', 'I think he took an overdose.'])('a medical emergency with no labels at all still gets the fixed reply with the pointers when research fails: %s', async message => {
  fixture.mode = 'error';
  const r = await run('Do this immediately.', {message, intent:'factual', sensitivities:[]});
  expect(r.state.calls.stream ?? 0).toBe(0); expect(r.text).toContain('988');
});
it('self-harm wording with no labels is answered by the model (no research wait) and still carries the pointers', async () => {
  fixture.mode = 'error';
  const r = await run('I am here with you.', {message:'I want to hurt myself tonight.', intent:'factual', sensitivities:[]});
  expect(fixture.calls).toBe(0); expect(r.state.calls.stream ?? 0).toBeGreaterThan(0);
  expect(r.text).toContain('988'); expect(r.text).toContain('I am here with you.');
});
it('keeps explicit evidence requests fail-closed even without the word web', async () => {
  fixture.mode = 'error'; const r = await run('Invented fact.',{message:'Find studies about forming habits.'});
  expect(r.state.calls.stream ?? 0).toBe(0); expect(r.text).toMatch(/unavailable|could not verify/i);
});

it('reviews factual web synthesis as well as personal advice before publishing it', async () => {
  vi.stubEnv('AI_PROVIDER','remote'); vi.stubEnv('ADVICE_REVIEW_ENABLED','true'); resetEnvCache();
  const r=await run('Draft with a citation [W1].',{intent:'factual'});
  expect(fixture.reviews).toBe(1); expect(fixture.researchOnly).toBe(true); expect(r.text).toContain('Verified finding from the supplied source');
});

it('defaults remote vaults to deep research and preserves explicit quick choice', async () => {
  vi.stubEnv('AI_PROVIDER', 'remote'); resetEnvCache();
  expect(defaultSettings().researchDepth).toBe('deep');
  await updateSettings({ researchDepth: 'auto' }); await run(); expect(fixture.depth).toBe('deep');
  await updateSettings({ researchDepth: 'quick' }); await run(); expect(fixture.depth).toBe('quick');
});

it('reviews factual evidence retrieved voluntarily after generation starts', async () => {
  vi.stubEnv('AI_PROVIDER', 'remote'); vi.stubEnv('ADVICE_REVIEW_ENABLED', 'true'); resetEnvCache();
  const r = await run('Unsupported extra detail [W1].', { intent: 'factual', voluntaryResearch: true, message: 'Explain this general topic.' });
  expect(fixture.calls).toBe(1); expect(fixture.reviews).toBe(1);
  expect(r.text).toContain('Verified finding'); expect(r.text).not.toContain('Unsupported extra detail');
});
it('preserves the existing quick preflight for non-remote auto settings', async () => {
  await updateSettings({ researchDepth: 'auto' }); await run(); expect(fixture.depth).toBe('quick');
});

it('shows retrieved links when a factual review combines source claims without separate support', async () => {
  vi.stubEnv('AI_PROVIDER','remote'); vi.stubEnv('ADVICE_REVIEW_ENABLED','true'); resetEnvCache();
  fixture.count = 2; fixture.reviewAnswer = 'Both sources recommend the same remedy [W1][W2].';
  const r = await run('Finding [W1].', {intent:'factual'});
  expect(r.text).not.toContain('same remedy'); expect(r.text).toContain('Retrieved study');
  expect(r.events.some(e => e.type === 'warning' && e.code === 'research_source_comparison')).toBe(true);
});
