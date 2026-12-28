// countModelCalls counts real model calls, including a JSON call's internal repair attempt.
import { afterEach, expect, it, vi } from 'vitest';
import { resetEnvCache } from '@/server/config';
import { z } from 'zod';
import type { AIProvider, JsonRequest, StreamRequest, TextRequest } from '@/server/ai/provider';
import { countModelCalls, ModelCallBudgetExceeded } from '@/server/orchestrator/quick-budget';

afterEach(() => { vi.unstubAllEnvs(); resetEnvCache(); });

class Fake {
  readonly name = 'fake';
  texts = 0;
  async generateText(_req: TextRequest) { this.texts++; return { text: this.texts === 1 ? 'not json' : '{"a":1}', usage: {}, model: 'f' }; }
  // like OpenRouterProvider: a malformed first reply is repaired with a second generateText
  async generateJSON<T>(req: JsonRequest<T>) {
    for (let i = 0; i < 2; i++) {
      const r = await this.generateText(req);
      try { return { data: req.schema.parse(JSON.parse(r.text)), usage: {}, model: 'f' }; } catch { /* repair */ }
    }
    throw new Error('malformed');
  }
  async *stream(_req: StreamRequest) { yield { type: 'completed' as const, text: 'x', usage: {}, model: 'f' }; }
  async searchWeb() { return { findings: '', sources: [], queriesRun: [], usage: {}, model: 'f' }; }
}

it('a JSON repair attempt is a second call and is refused once the limit is used', async () => {
  const fake = new Fake();
  let exceeded: ModelCallBudgetExceeded | null = null;
  const { provider, used } = countModelCalls(fake as unknown as AIProvider, 1, e => { exceeded = e; });
  await expect(provider.generateJSON({ input: 'q', schema: z.object({ a: z.number() }), schemaName: 's' })).rejects.toBeInstanceOf(ModelCallBudgetExceeded);
  expect(fake.texts).toBe(1); expect(used()).toBe(1); expect(exceeded).not.toBeNull();
});

it('within the limit every method still reaches the provider, with its own state', async () => {
  vi.stubEnv('SECURE_MODE', 'false'); resetEnvCache();
  const fake = new Fake();
  const { provider, used } = countModelCalls(fake as unknown as AIProvider, 4, () => undefined);
  const r = await provider.generateJSON({ input: 'q', schema: z.object({ a: z.number() }), schemaName: 's' });
  expect(r.data).toEqual({ a: 1 }); expect(used()).toBe(2);
  for await (const _ of provider.stream({ input: [] })) { /* drain */ }
  expect(used()).toBe(3);
  await provider.searchWeb({ query: 'q' }); // the hosted search tool is a model call outside remote/secure mode
  expect(used()).toBe(4);
  await expect(provider.generateText({ input: 'q' })).rejects.toBeInstanceOf(ModelCallBudgetExceeded);
  expect(provider.name).toBe('fake');
});

it('SearXNG search in secure mode is not a model call', async () => {
  vi.stubEnv('SECURE_MODE', 'true'); resetEnvCache();
  const { provider, used } = countModelCalls(new Fake() as unknown as AIProvider, 1, () => undefined);
  await provider.searchWeb({ query: 'q' });
  expect(used()).toBe(0);
});
