// Jarvis quick (voice) research: plan + one extraction = 2 model calls, one search, a short hard deadline.
import { afterEach, expect, it, vi } from 'vitest';
import { resetEnvCache } from '@/server/config';
import { QUICK_RESEARCH_LIMITS, runResearch } from '@/server/research';
import type { AIProvider } from '@/server/ai/provider';

const searches = vi.hoisted(() => ({ n: 0 }));
vi.mock('@/server/research/search', () => ({
  runSearches: vi.fn(async (_ai: unknown, angles: Array<{ query: string; angle: string }>) => angles.map(a => {
    searches.n++;
    return { angle: a, ok: true, findings: `Findings: a regular wake time helps sleep. https://example.org/a`, sources: [{ url: 'https://example.org/a', title: 'A' }], queriesRun: [a.query] };
  })),
}));

afterEach(() => { vi.unstubAllEnvs(); resetEnvCache(); searches.n = 0; });

it('quick research limits allow one search, two model calls and at most 40 s', async () => {
  vi.stubEnv('AI_PROVIDER', 'remote'); resetEnvCache();
  expect(QUICK_RESEARCH_LIMITS.maxInitialQueries?.quick).toBe(1);
  expect(QUICK_RESEARCH_LIMITS.overallTimeoutMs).toBeLessThanOrEqual(40_000);
  let calls = 0;
  const ai = {
    name: 'fake',
    async generateJSON(req: { schema: { parse: (x: unknown) => unknown }; schemaName?: string }) {
      calls++;
      const data = req.schemaName?.includes('plan')
        ? { queries: [{ query: 'wind down sleep', angle: 'overview' }, { query: 'evening routine', angle: 'evidence' }] }
        : { claims: [] };
      try { return { data: req.schema.parse(data), usage: {}, model: 'f' }; } catch { return { data: req.schema.parse({ ...data, queries: [], claims: [] }), usage: {}, model: 'f' }; }
    },
  } as unknown as AIProvider;
  await runResearch({ question: 'What helps people wind down before sleep?', focus: null, depth: 'quick' }, { ai }, { noCache: true, limits: QUICK_RESEARCH_LIMITS });
  expect(searches.n).toBeLessThanOrEqual(1);
  expect(calls).toBeLessThanOrEqual(2);
});
