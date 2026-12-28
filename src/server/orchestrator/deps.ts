import type {
  AdvicePreferences,
  ContextDomain,
  ContextDocDTO,
  ContextDocSlug,
  ContextRoute,
  DebugCandidate,
  EvidenceItem,
  MemoryDTO,
  QueryAnalysis,
  Visibility,
} from "@/shared/types";
import type { AIProvider, InputMessage } from "@/server/ai/provider";
import type { KnowledgeChunkResponse } from "@/shared/api";

/**
 * Everything runChat needs from sibling modules, expressed as module contracts. Injected so unit tests can
 * use fakes; `defaultDeps()` (default-deps.ts) wires the real implementations.
 */
export interface RagDeps {
  retrieveKnowledge(input: {
    query: string;
    subqueries?: string[];
    domains?: ContextDomain[];
    categories?: string[];
    visibility?: Visibility[];
    sourceIds?: string[];
    candidates?: number;
    limit?: number;
    rerank?: boolean;
    recencyMatters?: boolean;
  }): Promise<{ evidence: EvidenceItem[]; candidates: DebugCandidate[]; latencyMs: Record<string, number>; degraded?: string[] }>;
  getChunkPassage(chunkId: string): Promise<KnowledgeChunkResponse | null>;
}

export interface ContextDeps {
  routeContext(query: string, opts?: { analysis?: QueryAnalysis; recentText?: string }): Promise<ContextRoute>;
  retrieveLifeContext(input: { query: string; route: ContextRoute; limit?: number }): Promise<EvidenceItem[]>;
  getAdvicePreferences(): Promise<AdvicePreferences>;
  getContextDoc(slug: ContextDocSlug): Promise<ContextDocDTO>;
  listContextDocs(): Promise<ContextDocDTO[]>;
}

export interface MemoryDeps {
  retrieveMemories(input: { query: string; domains?: ContextDomain[]; limit?: number; includeEpisodic?: boolean }): Promise<EvidenceItem[]>;
  extractMemoryCandidates(input: {
    conversationId: string;
    userMessageId: string;
    userMessage: string;
    assistantMessage?: string;
    correctionLikely?: boolean;
    timezone?: string;
  }): Promise<{ failed?: boolean; saved: MemoryDTO[]; candidates: MemoryDTO[]; superseded: Array<{ old: MemoryDTO; new: MemoryDTO }> }>;
}

export interface ConversationMemoryDeps {
  buildConversationWindow(
    conversationId: string,
    opts?: { maxRecentMessages?: number; tokenBudget?: number },
  ): Promise<{ summary: string | null; recent: InputMessage[]; totalMessages: number }>;
  updateConversationSummaries(conversationId: string): Promise<void>;
  generateConversationTitle(conversationId: string): Promise<string | null>;
  markImportantMessages(conversationId: string): Promise<number>;
  retrieveConversations(input: { query: string; excludeConversationId?: string; limit?: number }): Promise<EvidenceItem[]>;
  listRecentEvents(input: { days?: number; limit?: number }): Promise<Array<{ at: string; kind: "memory" | "conversation"; text: string; conversationId?: string }>>;
}

export interface ChatDeps {
  ai: () => AIProvider;
  rag: RagDeps;
  context: ContextDeps;
  memory: MemoryDeps;
  conversationMemory: ConversationMemoryDeps;
}
