import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { resetEnvCache, env } from '@/server/config';
import { RemoteProvider } from '@/server/ai/remote-provider';
import { aiEnvConfig } from '@/server/ai/config';

beforeEach(() => {
  vi.stubEnv('AI_PROVIDER', 'remote'); vi.stubEnv('SECURE_MODE', 'true');
  vi.stubEnv('REMOTE_BASE_URL', 'http://remote-model-relay:8080/v1'); vi.stubEnv('REMOTE_MODEL', 'example-model');
  resetEnvCache();
});
afterEach(() => { vi.unstubAllEnvs(); resetEnvCache(); });
it('uses only the remote model and relay placeholder, independent of other provider credentials', () => {
  vi.stubEnv('OPENAI_API_KEY', 'fictional-unwanted-key'); resetEnvCache();
  expect(aiEnvConfig()).toMatchObject({ provider: 'remote', apiKey: 'relay-managed', model: 'example-model', utilityModel: 'example-model', reasoningEffort: 'none', utilityReasoningEffort: 'none' });
  expect(env().REMOTE_CONTEXT_WINDOW).toBe(131072);
});
it('forbids bypassing the fixed relay in the encrypted deployment', async () => {
  vi.stubEnv('REMOTE_BASE_URL', 'https://untrusted.example/v1'); resetEnvCache();
  await expect(new RemoteProvider().generateText({ input: 'hello' })).rejects.toMatchObject({ code: 'bad_request' });
});
it('forces compatible model optional reasoning parameters off and caps output even when callers ask for other settings', () => {
  const provider = new RemoteProvider();
  const parameters = (provider as any).parameters({ model: 'saved-old-model', reasoningEffort: 'high', maxOutputTokens: 999999 });
  expect(parameters).toMatchObject({ model: 'example-model', max_tokens: 16384 });
  expect(parameters).not.toHaveProperty('reasoning');
});
