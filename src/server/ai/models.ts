import { localModel, localOllamaUrl } from "@/server/ai/ollama-provider";
import { aiConfigured, aiEnvConfig } from "@/server/ai/config";
import { openaiClient } from "@/server/ai/openai-provider";
import { logger } from "@/server/log";

export type ModelCheck = { ok: true; verified: boolean } | { ok: false; reason: string };

/**
 * Best-effort check that the API key can use `model` (a typo in Settings would otherwise "brick" every chat).
 * Only a definite 404/"model not found" rejects; auth/network problems are reported as "unverified" so Settings still
 * works offline. Never throws.
 */
export async function checkModelAvailable(model: string): Promise<ModelCheck> {
  if (!aiConfigured()) return { ok: true, verified: false };
  try {
    if (aiEnvConfig().provider === "ollama") {
      localModel(model);
      const res = await fetch(`${localOllamaUrl()}/api/tags`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return { ok: false, reason: "The local Ollama service is unavailable." };
      const tags = await res.json() as { models?: Array<{ name: string }> };
      return tags.models?.some(m => m.name === model || m.name === `${model}:latest`) ? { ok: true, verified: true } : { ok: false, reason: "Pull this model into the local Ollama service first." };
    }
    if (["openrouter", "remote"].includes(aiEnvConfig().provider)) {
      const cfg = aiEnvConfig();
      const res = await fetch(`${cfg.baseURL}/models`, { headers: { Authorization: `Bearer ${cfg.apiKey}` }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) return { ok: true, verified: false };
      const catalog = await res.json() as { data?: Array<{ id: string }> };
      return catalog.data?.some((m) => m.id === model) ? { ok: true, verified: true } : { ok: false, reason: `The model “${model}” is not advertised by the configured provider.` };
    }
    await openaiClient().models.retrieve(model);
    return { ok: true, verified: true };
  } catch (e) {
    const err = e as { status?: number; code?: string; message?: string };
    if (err?.status === 404 || err?.code === "model_not_found") {
      return { ok: false, reason: `The model “${model}” isn't available for this API key. Check the spelling, or pick another model.` };
    }
    logger().info({ status: err?.status }, "model check inconclusive");
    return { ok: true, verified: false };
  }
}
