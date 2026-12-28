import fs from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { resetEnvCache } from '@/server/config';
import { getProviderSecret, providerSecretStatus, saveProviderSecret } from '@/server/ai/provider-secret';

beforeEach(() => { process.env.SECURE_MODE = 'true'; process.env.AI_PROVIDER = 'openrouter'; resetEnvCache(); });
it('persists only inside encrypted data dir, returns no key in status, and uses private modes', async () => {
  const apiKey = 'fictional_fixture_key_not_a_real_credential';
  await saveProviderSecret(apiKey);
  expect(getProviderSecret()).toBe(apiKey);
  expect(providerSecretStatus()).toEqual({ available: true, configured: true, provider: 'openrouter' });
  expect(JSON.stringify(providerSecretStatus())).not.toContain(apiKey);
  expect((await fs.stat(path.join(process.env.DATA_DIR!, 'config/provider.json'))).mode & 0o777).toBe(0o600);
});
it('local mode never reads API credential and cannot save one; rejects invalid keys', async () => {
  await expect(saveProviderSecret('bad\nkey')).rejects.toThrow();
  process.env.AI_PROVIDER = 'ollama'; resetEnvCache();
  expect(getProviderSecret()).toBe('');
  expect(providerSecretStatus()).toEqual({ available: false, configured: false, provider: 'ollama' });
  await expect(saveProviderSecret('fictional_fixture_key_not_a_real_credential')).rejects.toThrow();
});
