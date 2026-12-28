import { afterEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/transcribe/route';
import { resetEnvCache } from '@/server/config';
afterEach(() => { vi.unstubAllEnvs(); resetEnvCache(); });
it.each(['openai', 'openrouter', 'ollama'])('voice is disabled before parsing or network calls for %s', async provider => {
  vi.stubEnv('AI_PROVIDER', provider); resetEnvCache();
  const res = await POST(new NextRequest('http://localhost/api/transcribe', { method: 'POST', body: 'not audio' }));
  expect(res.status).toBe(400);
  expect((await res.json()).error.message).toContain('Voice input is disabled');
});
it('still rejects cross-origin requests', async () => {
  const res = await POST(new NextRequest('http://localhost/api/transcribe', { method: 'POST', headers: { origin: 'https://evil.example', host: 'localhost' } }));
  expect(res.status).toBe(403);
});
