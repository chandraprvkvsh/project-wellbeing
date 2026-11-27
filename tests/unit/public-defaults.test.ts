import { afterEach, expect, it, vi } from 'vitest';
import { env, resetEnvCache } from '@/server/config';
import { aiConfigured, aiEnvConfig } from '@/server/ai/config';
import { templateFor, isTemplateOnly } from '@/server/context/templates';
import { CONTEXT_DOC_SLUGS } from '@/shared/types';
import { loadManifest } from '@/server/rag/manifest';
import { DEFAULT_ADVICE } from '@/server/context/advice';

afterEach(() => { vi.unstubAllEnvs(); resetEnvCache(); });
it('requires an explicit local model rather than inheriting a model choice', () => {
  vi.stubEnv('AI_PROVIDER', 'ollama'); vi.stubEnv('OLLAMA_MODEL', ''); resetEnvCache();
  expect(env().OLLAMA_MODEL).toBe('');
  expect(aiConfigured()).toBe(false);
});
it('uses only the explicitly selected compatible endpoint, model and credential', () => {
  vi.stubEnv('AI_PROVIDER', 'remote'); vi.stubEnv('SECURE_MODE', 'false');
  vi.stubEnv('REMOTE_BASE_URL', 'https://llm.example/v1'); vi.stubEnv('REMOTE_MODEL', 'example-model');
  vi.stubEnv('REMOTE_API_KEY', 'synthetic-provider-credential'); vi.stubEnv('OPENAI_API_KEY', 'synthetic-unrelated-credential');
  resetEnvCache();
  expect(aiEnvConfig()).toMatchObject({ provider: 'remote', baseURL: 'https://llm.example/v1', model: 'example-model', apiKey: 'synthetic-provider-credential' });
});
it('ships an empty library, empty context templates and balanced advice defaults', () => {
  expect(loadManifest()).toEqual([]);
  for (const slug of CONTEXT_DOC_SLUGS) expect(isTemplateOnly(templateFor(slug)), slug).toBe(true);
  expect(Object.values(DEFAULT_ADVICE).every(value => value === 'balanced')).toBe(true);
});
