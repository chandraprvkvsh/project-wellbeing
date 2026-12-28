import { OllamaProvider } from "@/server/ai/ollama-provider";
import { env } from "@/server/config";
import { OpenRouterProvider } from "@/server/ai/openrouter-provider";
import { RemoteProvider } from "@/server/ai/remote-provider";
import type { AIProvider } from "@/server/ai/provider";
import { OpenAIProvider } from "@/server/ai/openai-provider";

export * from "@/server/ai/provider";
export * from "@/server/ai/config";
export { embedTexts, embedQuery, embedAndStore, deleteEmbeddings, type EmbeddingOwnerType, type EmbedItem } from "@/server/ai/embeddings";

let provider: AIProvider | undefined;
/** The app-wide AI provider. Swap the implementation here (or inject a fake in tests via setAIProvider). */
export function ai(): AIProvider {
  provider ??= env().AI_PROVIDER === "remote" ? new RemoteProvider() : env().AI_PROVIDER === "ollama" ? new OllamaProvider() : env().AI_PROVIDER === "openrouter" ? new OpenRouterProvider() : new OpenAIProvider();
  return provider;
}
export function setAIProvider(p: AIProvider | undefined): void {
  provider = p;
}
