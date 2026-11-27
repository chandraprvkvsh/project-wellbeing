import { afterEach, expect, it, vi } from 'vitest';
import { sseResponse } from '@/server/http';
afterEach(() => vi.useRealTimers());
it('keeps long inference streams active and removes heartbeat timers on disconnect', async () => {
  vi.useFakeTimers(); let release!: () => void; let signal!: AbortSignal;
  const response = sseResponse(async (_send, s) => { signal = s; await new Promise<void>(r => { release = r; }); }, 'fictional-heartbeat');
  const reader = response.body!.getReader();
  const pending = reader.read();
  try {
    await vi.advanceTimersByTimeAsync(15000);
    const value = await Promise.race([pending, Promise.resolve(undefined)]);
    expect(value && new TextDecoder().decode(value.value)).toBe(': heartbeat\n\n');
    await reader.cancel(); expect(signal.aborted).toBe(true); expect(vi.getTimerCount()).toBe(0);
  } finally { await reader.cancel(); release(); }
});
it('clears the heartbeat after a completed response', async () => {
  vi.useFakeTimers();
  const response = sseResponse(async send => { send({type:'done'}); }, 'fictional-complete');
  expect(await response.text()).toContain('done'); expect(vi.getTimerCount()).toBe(0);
});
