import { AppError, AI_NOT_CONFIGURED_MESSAGE, AI_UNAVAILABLE_MESSAGE } from "@/server/errors";

interface ApiErrorLike {
  status?: number;
  code?: string | null;
  type?: string | null;
  message?: string;
  name?: string;
  error?: { code?: string | null; type?: string | null; message?: string } | null;
}

/** Messages shown to the user. They always say what happened, what to do, and that local data is safe. */
export const AI_MESSAGES = {
  auth: "OpenAI rejected the API key (it looks invalid, revoked or for another organisation). Fix OPENAI_API_KEY in .env and restart (docker compose up -d). Your local data is safe.",
  quota:
    "Your OpenAI account has no remaining credit or has hit its billing limit. Add credit or raise the limit at platform.openai.com → Settings → Billing, then try again. Your local data is safe.",
  rate: "OpenAI is rate-limiting requests right now. Wait a few seconds and try again.",
  context:
    "That message plus its context is too long for the model. Shorten it — or put long material into Build My Life Context (Life Context page) or upload it as a document instead of pasting it into chat.",
  empty: "The model finished without writing an answer this time. Please try again or rephrase.",
  modelUnavailable: (model: string) =>
    `The model “${model}” isn't available for this API key. Open Settings and choose another model (the default is set by OPENAI_MODEL).`,
} as const;

/** Maps any error thrown by the OpenAI SDK / fetch layer to a specific, user-presentable AppError. */
export function classifyAiError(e: unknown, ctx: { model?: string } = {}): AppError {
  if (e instanceof AppError) return e;
  const err = e as ApiErrorLike;
  const code = String(err?.code ?? err?.error?.code ?? "");
  const type = String(err?.type ?? err?.error?.type ?? "");
  const text = `${err?.message ?? ""} ${err?.error?.message ?? ""}`;
  const status = err?.status;

  if (err?.name === "AbortError" || /\baborted\b/i.test(text)) return new AppError("bad_request", "Request cancelled.");
  if (code === "context_length_exceeded" || /context length|maximum context|too many tokens|input is too long|reduce the length/i.test(text)) {
    return new AppError("ai_context_too_long", AI_MESSAGES.context);
  }
  if (status === 401 || code === "invalid_api_key" || code === "invalid_organization" || /incorrect api key|invalid api key/i.test(text)) {
    return new AppError("ai_auth_failed", AI_MESSAGES.auth);
  }
  if (code === "insufficient_quota" || type === "insufficient_quota" || code === "billing_hard_limit_reached" || /exceeded your current quota|billing (hard )?limit|insufficient (funds|quota)/i.test(text)) {
    return new AppError("ai_quota_exceeded", AI_MESSAGES.quota);
  }
  if (status === 429 || code === "rate_limit_exceeded" || type === "rate_limit_exceeded") return new AppError("ai_rate_limited", AI_MESSAGES.rate);
  if (code === "model_not_found" || (status === 404 && /model/i.test(text)) || /does not exist or you do not have access|model .* (not found|does not exist)|invalid model/i.test(text)) {
    return new AppError("ai_model_unavailable", AI_MESSAGES.modelUnavailable(ctx.model ?? "selected model"), { model: ctx.model });
  }
  if (status === 400) return new AppError("bad_request", `The AI request was rejected: ${(err?.message ?? "bad request").slice(0, 300)}`);
  return new AppError("ai_unavailable", AI_UNAVAILABLE_MESSAGE);
}

export function notConfiguredError(): AppError {
  return new AppError("ai_not_configured", AI_NOT_CONFIGURED_MESSAGE);
}

/** True for failures that will not fix themselves on a retry (bad key, no credit, unknown model, too long). */
export function isPermanentAiError(e: unknown): boolean {
  return e instanceof AppError && ["ai_not_configured", "ai_auth_failed", "ai_quota_exceeded", "ai_model_unavailable", "ai_context_too_long"].includes(e.code);
}
