import { z } from 'zod';
import { parseJson, route } from '@/server/http';
import { providerSecretStatus, saveProviderSecret } from '@/server/ai/provider-secret';
export const dynamic = "force-dynamic";
export const GET = route(async () => providerSecretStatus());
export const PUT = route(async ({ req }) => {
  const body = await parseJson(req, z.object({ apiKey: z.string().min(16).max(512) }).strict());
  await saveProviderSecret(body.apiKey);
  return providerSecretStatus();
});
