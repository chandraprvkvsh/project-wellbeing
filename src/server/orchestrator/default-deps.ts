import { ai } from "@/server/ai";
import * as context from "@/server/context";
import * as conversationMemory from "@/server/conversation-memory";
import * as memory from "@/server/memory";
import type { ChatDeps, RagDeps } from "@/server/orchestrator/deps";

/** Everything except RAG, wired to the real sibling modules. */
export function buildDeps(rag: RagDeps): ChatDeps {
  return {
    ai,
    rag,
    context: {
      routeContext: context.routeContext,
      retrieveLifeContext: context.retrieveLifeContext,
      getAdvicePreferences: context.getAdvicePreferences,
      getContextDoc: context.getContextDoc,
      listContextDocs: context.listContextDocs,
    },
    memory: { retrieveMemories: memory.retrieveMemories, extractMemoryCandidates: memory.extractMemoryCandidates },
    conversationMemory: {
      buildConversationWindow: conversationMemory.buildConversationWindow,
      updateConversationSummaries: conversationMemory.updateConversationSummaries,
      generateConversationTitle: conversationMemory.generateConversationTitle,
      markImportantMessages: conversationMemory.markImportantMessages,
      retrieveConversations: conversationMemory.retrieveConversations,
      listRecentEvents: conversationMemory.listRecentEvents,
    },
  };
}

/** Production wiring (kept out of chat.ts so unit tests can inject fakes without loading the real modules). */
export async function defaultDeps(): Promise<ChatDeps> {
  const rag = await import("@/server/rag");
  return buildDeps({ retrieveKnowledge: rag.retrieveKnowledge, getChunkPassage: rag.getChunkPassage });
}
