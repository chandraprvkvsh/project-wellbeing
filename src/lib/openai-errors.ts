import type { TestOpenAIResponse } from "@/shared/api";

/** Turn an OpenAI SDK/network error into a plain-language reason + next step. Pure → unit-tested. */
export function explainOpenAIError(e: unknown): Pick<TestOpenAIResponse, "reason" | "message"> {
  const err = (e ?? {}) as { status?: number; code?: string; message?: string; cause?: { code?: string } };
  const code = err.code ?? err.cause?.code ?? "";
  if (err.status === 401) return { reason: "invalid_key", message: "OpenAI rejected the API key. Check OPENAI_API_KEY in your .env file for typos or extra spaces, then restart the app." };
  if (err.status === 429 && /quota|billing|insufficient/i.test(`${err.code} ${err.message}`)) return { reason: "no_quota", message: "The key is valid but the OpenAI account has no remaining credit. Add billing or credit at platform.openai.com, then test again." };
  if (err.status === 429) return { reason: "rate_limited", message: "OpenAI is rate-limiting this key right now. Wait a minute and test again." };
  if (err.status === 404 || (err.status === 400 && /model/i.test(err.message ?? ""))) return { reason: "model_not_found", message: "The key works, but it can't use the configured model. Pick another model in Settings → AI, or change OPENAI_MODEL in .env." };
  if (!err.status && (["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"].includes(code) || /fetch failed|network|connection/i.test(err.message ?? ""))) {
    return { reason: "network", message: "Couldn't reach OpenAI. Check your internet connection (and any proxy or VPN). Your local data is unaffected." };
  }
  return { reason: "unknown", message: `OpenAI returned an unexpected error${err.status ? ` (${err.status})` : ""}. Your local data is unaffected.` };
}
