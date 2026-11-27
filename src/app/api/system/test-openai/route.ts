import { env } from "@/server/config";
import { ai } from "@/server/ai";
import { aiConfigured, resolveUtilityModel } from "@/server/ai/config";
import { route } from "@/server/http";
import { AppError } from "@/server/errors";
import { explainOpenAIError } from "@/lib/openai-errors";
import type { TestOpenAIResponse } from "@/shared/api";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** POST /api/system/test-openai — one tiny real call so the first-run guide can say plainly whether the key works. */
export const POST = route(
  async () => {
    const { model, reasoningEffort } = resolveUtilityModel();
    if (!aiConfigured()) {
      const out: TestOpenAIResponse = { ok: false, model, latencyMs: null, reason: "no_key", message: env().SECURE_MODE ? "AI is not configured. Set an explicit model and connection settings for the selected secure local or API deployment, then recreate the services." : "AI is not configured. Set a model and the selected provider settings in .env, then recreate the app." };
      return out;
    }

    const t0 = performance.now();
    try {
      await ai().generateText({ model, input: "Reply with the single word: ok", maxOutputTokens: 512, reasoningEffort, signal: AbortSignal.timeout(60000) });
      const out: TestOpenAIResponse = { ok: true, model, latencyMs: Math.round(performance.now() - t0), reason: "ok", message: `Connected. ${model} answered in ${Math.round(performance.now() - t0)} ms.` };
      return out;
    } catch (e) {
      const explained = explainOpenAIError(e);
      const out: TestOpenAIResponse = { ok: false, model, latencyMs: null, ...explained };
      if (e instanceof AppError) {
        out.reason = e.code === "ai_auth_failed" ? "invalid_key" : e.code === "ai_quota_exceeded" ? "no_quota" : e.code === "ai_rate_limited" ? "rate_limited" : e.code === "ai_model_unavailable" ? "model_not_found" : "unknown";
        out.message = e.message;
      }
      return out;
    }
  },
  { rateLimit: 10 },
);
