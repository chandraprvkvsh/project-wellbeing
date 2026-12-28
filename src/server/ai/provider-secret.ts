import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { env } from '@/server/config';
import { AppError } from '@/server/errors';

const Key = z.string().min(16).max(512).regex(/^[a-zA-Z0-9_-]+$/);
const file = () => path.join(env().DATA_DIR, 'config', 'provider.json');
const available = () => env().SECURE_MODE && env().AI_PROVIDER === 'openrouter';

/** Called only by server configuration, never passed to a model/tool or returned to the browser. */
export function getProviderSecret(): string {
  if (!available()) return '';
  try {
    const parsed = Key.safeParse(JSON.parse(fs.readFileSync(file(), 'utf8')).apiKey);
    return parsed.success ? parsed.data : '';
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw new AppError('ai_not_configured', 'Provider configuration could not be read. Reconfigure it in Settings.');
  }
}
export function providerSecretStatus() {
  return { available: available(), configured: !!getProviderSecret(), provider: env().AI_PROVIDER };
}
export async function saveProviderSecret(key: string): Promise<void> {
  if (!available()) throw new AppError('forbidden', 'API credentials are unavailable in the local profile.');
  const apiKey = Key.parse(key);
  const parent = path.dirname(file());
  await fs.promises.mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = path.join(parent, `.provider-${randomUUID()}`);
  try {
    const handle = await fs.promises.open(temporary, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify({ apiKey })); await handle.sync(); }
    finally { await handle.close(); }
    await fs.promises.rename(temporary, file());
    const directory = await fs.promises.open(parent, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await fs.promises.unlink(temporary).catch(() => {}); }
}
