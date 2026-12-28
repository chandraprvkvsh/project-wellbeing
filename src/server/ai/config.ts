import { env } from "@/server/config";
import { getSettings } from "@/server/settings";
import { getProviderSecret } from './provider-secret';

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";

/** Static (env) AI configuration. Model ids live ONLY in env / settings — never hard-code them elsewhere. */
export function aiEnvConfig() {
  const e = env();
  const local = e.AI_PROVIDER === "ollama";
  const router = e.AI_PROVIDER === "openrouter";
  const remote = e.AI_PROVIDER === "remote";
  return {
    provider: e.AI_PROVIDER,
    apiKey: remote ? (e.SECURE_MODE ? "relay-managed" : e.REMOTE_API_KEY) : local ? "" : router ? (e.SECURE_MODE ? getProviderSecret() : e.OPENROUTER_API_KEY) : e.OPENAI_API_KEY,
    baseURL: remote ? e.REMOTE_BASE_URL : local ? e.OLLAMA_BASE_URL : router ? e.OPENROUTER_BASE_URL : e.OPENAI_BASE_URL,
    model: remote ? e.REMOTE_MODEL : local ? e.OLLAMA_MODEL : router ? e.OPENROUTER_MODEL : e.OPENAI_MODEL,
    reasoningEffort: (remote ? "none" : e.OPENAI_REASONING_EFFORT) as ReasoningEffort,
    utilityModel: remote ? e.REMOTE_MODEL : local ? e.OLLAMA_MODEL : router ? e.OPENROUTER_UTILITY_MODEL || e.OPENROUTER_MODEL : e.OPENAI_UTILITY_MODEL || e.OPENAI_MODEL,
    utilityReasoningEffort: (remote ? "none" : e.OPENAI_UTILITY_REASONING_EFFORT) as ReasoningEffort,
    embeddingModel: e.OPENAI_EMBEDDING_MODEL,
    embeddingDimensions: e.OPENAI_EMBEDDING_DIMENSIONS,
  };
}

export interface ResolvedModel {
  model: string;
  reasoningEffort: ReasoningEffort;
}

/** The model used for user-facing chat answers: user settings override env defaults. */
export async function resolveChatModel(): Promise<ResolvedModel> {
  const s = await getSettings();
  return { model: s.model, reasoningEffort: s.reasoningEffort };
}

/** The model used for utility calls (titles, extraction, rerank, query analysis). Cheaper/faster by default. */
export function resolveUtilityModel(): ResolvedModel {
  const c = aiEnvConfig();
  return { model: c.utilityModel, reasoningEffort: c.utilityReasoningEffort };
}

export function aiConfigured(): boolean {
  const config = aiEnvConfig();
  return config.model.trim().length > 0 && (config.provider === "ollama" || (config.apiKey.length > 0 && (config.provider !== "remote" || !!config.baseURL)));
}

/** OpenRouter text mode never sends private text to an embeddings endpoint. */
export function embeddingsEnabled(): boolean {
  return env().AI_PROVIDER === "openai" && env().EMBEDDINGS_ENABLED && !!env().OPENAI_EMBEDDING_MODEL.trim();
}
