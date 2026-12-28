import { expect, it, vi } from 'vitest';
import { runAdvisorResearch } from '@/server/orchestrator/advisor-workflow';

it('minimizes before research, follows fixed stages, and returns evidence only after validation', async () => {
  const order: string[] = [];
  const result = await runAdvisorResearch({ required: true, signal: new AbortController().signal,
    minimize: async () => { order.push('minimize'); return 'public walking guidelines'; },
    research: async question => { order.push(question); return { ok: true, output: 'retrieved' }; },
    validate: () => { order.push('validate'); return true; },
  });
  expect(order).toEqual(['minimize', 'public walking guidelines', 'validate']);
  expect(result).toEqual({ failed: false, output: 'retrieved' });
});
it('fails closed on minimization or retrieval failure, and does no work when disabled', async () => {
  const research = vi.fn(async () => ({ ok: true, output: 'untrusted' }));
  const validate = vi.fn(() => true);
  const base = { signal: new AbortController().signal, minimize: async () => null, research, validate };
  expect(await runAdvisorResearch({ ...base, required: true })).toEqual({ failed: true, output: '' });
  expect(research).not.toHaveBeenCalled(); expect(validate).not.toHaveBeenCalled();
  expect(await runAdvisorResearch({ ...base, required: false })).toEqual({ failed: false, output: '' });
  expect(await runAdvisorResearch({ ...base, required: true, minimize: async () => 'public topic', research: async () => ({ ok: false, output: 'bad' }) })).toEqual({ failed: true, output: '' });
  expect(await runAdvisorResearch({ ...base, required: true, minimize: async () => 'public topic', validate: () => false })).toEqual({ failed: true, output: '' });
});
it('honors abort before invoking any capability and between stages', async () => {
  const controller = new AbortController(); const research = vi.fn(); controller.abort();
  await expect(runAdvisorResearch({ required: true, signal: controller.signal, minimize: async () => 'public', research, validate: () => true })).rejects.toThrow();
  expect(research).not.toHaveBeenCalled();
});
it('returns a bounded failure when preparation never settles, without starting search', async () => {
  const research = vi.fn();
  const work = runAdvisorResearch({ required: true, timeoutMs: 30, signal: new AbortController().signal,
    minimize: () => new Promise(() => {}), research, validate: () => true } as any);
  const result = await Promise.race([work, new Promise(resolve => setTimeout(() => resolve('HUNG'), 200))]);
  expect(result).toEqual({ failed: true, output: '' }); expect(research).not.toHaveBeenCalled();
});
