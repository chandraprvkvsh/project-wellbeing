/**
 * Shared domain types — imported by BOTH server and client code. Keep this file dependency-free
 * (types + plain constants only) so it is safe to bundle into the browser.
 */

// ------------------------------------------------------------------ life-context domains
/** The 20 Markdown-backed Life Context documents (file name == slug + ".md"). */
export const CONTEXT_DOC_SLUGS = [
  "about-me",
  "personality",
  "values",
  "career",
  "business",
  "goals",
  "health",
  "fitness",
  "finances",
  "relationships",
  "family",
  "habits",
  "productivity",
  "learning",
  "philosophy",
  "spirituality",
  "aspirations",
  "current-challenges",
  "preferences",
  "decision-principles",
] as const;
export type ContextDocSlug = (typeof CONTEXT_DOC_SLUGS)[number];

export const CONTEXT_DOC_TITLES: Record<ContextDocSlug, string> = {
  "about-me": "About Me",
  personality: "Personality",
  values: "Values",
  career: "Career",
  business: "Business",
  goals: "Goals",
  health: "Health",
  fitness: "Fitness",
  finances: "Finances",
  relationships: "Relationships",
  family: "Family",
  habits: "Habits",
  productivity: "Productivity",
  learning: "Learning",
  philosophy: "Philosophy",
  spirituality: "Spirituality",
  aspirations: "Aspirations",
  "current-challenges": "Current Challenges",
  preferences: "Preferences",
  "decision-principles": "Decision Principles",
};

/** Coarser routing domains used by the ContextRouter / query analyzer. */
export const CONTEXT_DOMAINS = [
  "identity",
  "personality",
  "career",
  "business",
  "health",
  "fitness",
  "finance",
  "relationships",
  "family",
  "goals",
  "habits",
  "productivity",
  "philosophy",
  "spirituality",
  "learning",
] as const;
export type ContextDomain = (typeof CONTEXT_DOMAINS)[number];

/** Which Markdown docs each routing domain pulls in (first = highest priority). `preferences` is always added. */
export const DOMAIN_DOCS: Record<ContextDomain, ContextDocSlug[]> = {
  identity: ["about-me", "values", "aspirations", "current-challenges"],
  personality: ["personality", "values", "decision-principles", "about-me"],
  career: ["career", "about-me", "business", "goals", "personality", "values", "decision-principles"],
  business: ["business", "career", "finances", "goals", "decision-principles", "personality"],
  health: ["health", "fitness", "habits", "goals"],
  fitness: ["fitness", "health", "habits", "goals"],
  finance: ["finances", "goals", "decision-principles", "values", "career"],
  relationships: ["relationships", "values", "personality", "family", "decision-principles"],
  family: ["family", "relationships", "values", "about-me"],
  goals: ["goals", "aspirations", "current-challenges", "values", "career"],
  habits: ["habits", "productivity", "health", "goals", "personality"],
  productivity: ["productivity", "habits", "goals", "personality", "current-challenges"],
  philosophy: ["philosophy", "values", "spirituality", "decision-principles"],
  spirituality: ["spirituality", "philosophy", "values", "aspirations"],
  learning: ["learning", "goals", "career", "personality"],
};

// ------------------------------------------------------------------ statements / memory kinds
export const STATEMENT_KINDS = ["FACT", "PREFERENCE", "GOAL", "BELIEF", "INFERENCE", "HYPOTHESIS", "TEMPORARY_STATE"] as const;
export type StatementKind = (typeof STATEMENT_KINDS)[number];
export type Permanence = "long_term" | "medium_term" | "temporary";
export type MemoryType = "episodic" | "semantic";
export type MemoryStatus = "candidate" | "active" | "disabled" | "superseded" | "rejected";

// ------------------------------------------------------------------ evidence model
/** USER_DOCUMENT = the user's own uploaded (USER_PRIVATE) documents — never conflated with public BOOK/RESEARCH sources. */
export type EvidenceType = "PERSONAL_CONTEXT" | "MEMORY" | "CONVERSATION" | "BOOK" | "RESEARCH" | "USER_DOCUMENT" | "WEB" | "USER_MESSAGE";
export type Visibility = "PUBLIC" | "USER_PRIVATE";

/** Short citation labels the model must use inline: P=personal context, M=memory, C=conversation, K=knowledge (book/research), U=user document, W=web. */
export type CitationLabel = string; // e.g. "P1", "M2", "C1", "K3", "W1"

export interface EvidenceSource {
  title: string;
  author?: string | null;
  url?: string | null;
  chapter?: string | null;
  section?: string | null;
  publicationYear?: number | null;
  domain?: string | null; // web domain OR context domain slug
  visibility?: Visibility;
  // pointers so the UI can open the retrieved passage
  sourceId?: string;
  documentId?: string;
  chunkId?: string;
  memoryId?: string;
  conversationId?: string;
  messageId?: string;
  contextSlug?: ContextDocSlug;
  /** The passage reads like an instruction aimed at an AI (found in a document/web page). Treat strictly as data. */
  suspicious?: boolean;
}

export interface EvidenceItem {
  /** Stable id within a response: chunk/memory/etc. id, or url for web. */
  id: string;
  /** Inline citation label assigned by evidence fusion, e.g. "K2". */
  label: CitationLabel;
  type: EvidenceType;
  source: EvidenceSource;
  content: string;
  /** Original bounded web passage, kept separate from model-derived claim summaries. */
  sourcePassage?: string;
  /** All of the following are normalised 0..1. */
  relevance: number;
  authority: number;
  recency: number;
  personalRelevance: number;
  confidence: number;
  /** Raw score components, surfaced in RAG debug mode. */
  scores?: { vector?: number; lexical?: number; rerank?: number; fused?: number; final?: number };
}

export interface WebSource {
  url: string;
  title: string;
  domain: string;
  snippet?: string;
  query?: string;
  /** true when the answer text actually cites this URL (vs. merely consulted during search). */
  cited?: boolean;
  retrieval?: "page" | "snippet";
  retrievedAt?: string;
}

// ------------------------------------------------------------------ query analysis
export type Intent =
  | "decision"
  | "advice"
  | "factual"
  | "emotional_support"
  | "planning"
  | "reflection"
  | "learning"
  | "personal_recall"
  | "smalltalk"
  | "context_update"
  | "other";

export interface SubQuery {
  question: string;
  /** Which corpora this subquestion should hit. */
  targets: Array<"personal_context" | "memory" | "conversation" | "knowledge" | "web">;
}

export interface QueryAnalysis {
  query: string;
  intent: Intent;
  domains: ContextDomain[];
  domainConfidence: number;
  domainReason: string;
  subqueries: SubQuery[];
  usePersonalContext: boolean;
  useKnowledge: boolean;
  useWeb: boolean;
  webReason?: string;
  timeSensitive: boolean;
  /** health | finance | mental_health | legal | relationships — triggers safety prompt sections. */
  sensitivities: Array<"health" | "finance" | "mental_health" | "relationships" | "legal">;
  /** True when the user message likely contradicts/corrects earlier information ("that's no longer true"). */
  correctionLikely: boolean;
}

export interface ContextRoute {
  domains: ContextDomain[];
  confidence: number;
  reason: string;
}

// ------------------------------------------------------------------ RAG debug
export interface DebugCandidate {
  id: string;
  type: EvidenceType;
  title: string;
  snippet: string;
  vectorScore?: number;
  lexicalScore?: number;
  fusedScore?: number;
  rerankScore?: number;
  finalScore?: number;
  selected: boolean;
  dropReason?: string; // "duplicate" | "below_threshold" | "budget" | ...
}

export interface RagDebug {
  query: string;
  analysis: QueryAnalysis;
  route: ContextRoute;
  subqueries: SubQuery[];
  candidates: DebugCandidate[];
  selected: string[]; // evidence ids
  toolsCalled: Array<{ name: string; arguments: unknown; status: string; latencyMs?: number; summary?: string }>;
  webSearches: Array<{ query: string; sources: WebSource[] }>;
  composition: {
    personalContext: number;
    memories: number;
    conversations: number;
    knowledge: number;
    userDocuments: number;
    web: number;
    approxTokens: number;
  };
  latencyMs: Record<string, number>;
}

// ------------------------------------------------------------------ "Why this answer?"
export interface WhyThisAnswer {
  personalContext: Array<{ label: string; detail: string }>;
  memories: Array<{ label: string; detail: string }>;
  conversations: Array<{ label: string; detail: string }>;
  knowledge: Array<{ label: string; detail: string }>;
  userDocuments: Array<{ label: string; detail: string }>;
  web: Array<{ label: string; detail: string }>;
  tools: string[];
  considerations: string[];
  /** One human-readable bullet list, e.g. ["Your career goals", "3 entrepreneurship sources"]. */
  summaryLines: string[];
}

// ------------------------------------------------------------------ memory candidates surfaced in chat
export interface MemoryDTO {
  id: string;
  type: MemoryType;
  kind: StatementKind;
  domain: string | null;
  content: string;
  confidence: number;
  importance: number;
  permanence: Permanence;
  status: MemoryStatus;
  userConfirmed: boolean;
  supersededBy: string | null;
  sourceConversationId: string | null;
  expiresAt: string | null;
  occurredAt: string | null;
  lastObservedAt: string;
  createdAt: string;
  updatedAt: string;
}

// ------------------------------------------------------------------ chat DTOs
export type MessageRole = "user" | "assistant" | "system";

export interface ToolActivity {
  id: string;
  name: string;
  status: "running" | "ok" | "error";
  summary?: string;
  latencyMs?: number;
}

export interface MessageMetadata {
  evidence?: EvidenceItem[];
  webSources?: WebSource[];
  toolActivity?: ToolActivity[];
  why?: WhyThisAnswer;
  memoryCandidates?: MemoryDTO[];
  usage?: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number };
  model?: string;
  analysis?: Pick<QueryAnalysis, "intent" | "domains" | "useKnowledge" | "useWeb" | "usePersonalContext">;
  error?: { code: string; message: string; /** some answer text was already produced before the failure */ partial?: boolean };
  degraded?: string[]; // e.g. ["web_search_failed", "rag_failed"]
  /** The model hit its output limit mid-answer: the text is incomplete (the UI can offer "Continue"). */
  truncated?: boolean;
  /** User message of an isolated question: its conversation is never recalled elsewhere and never feeds memory. */
  isolated?: boolean;
  /** The text is a model refusal (policy), not an answer. */
  refusal?: boolean;
  /** Result of the post-generation citation / link audit (fabricated labels and leaking links are removed from `content`). */
  citationCheck?: { valid: string[]; invalid: string[]; removedLinks: Array<{ url: string; reason: string }> };
}

export interface MessageDTO {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  status: "streaming" | "complete" | "error" | "cancelled";
  createdAt: string;
  metadata: MessageMetadata;
  feedback?: "up" | "down" | null;
}

export interface ConversationDTO {
  id: string;
  title: string;
  summary: string | null;
  topics: string[];
  starred: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
  snippet?: string; // search hit snippet
}

// ------------------------------------------------------------------ life context DTOs
export interface ContextEvidenceStatement {
  statement: string;
  kind: StatementKind;
  confidence: number;
  permanence: Permanence;
  source: string; // "interview" | "conversation" | "manual"
  sourceRef?: string | null; // conversationId, batchId...
  userConfirmed: boolean;
  lastObserved: string;
}

export interface ContextDocDTO {
  slug: ContextDocSlug;
  title: string;
  content: string;
  version: number;
  updatedAt: string;
  confidence: number | null; // mean confidence of evidence, null if none
  evidenceCount: number;
  generatedFromConversations: boolean;
}

export interface ContextVersionDTO {
  version: number;
  source: "manual" | "extraction" | "regenerate" | "restore" | "import" | "seed";
  changeSummary: string | null;
  createdAt: string;
  evidence: ContextEvidenceStatement[];
}

export interface ContextCandidateDTO {
  id: string;
  batchId: string;
  category: ContextDocSlug;
  statement: string;
  kind: StatementKind;
  confidence: number;
  permanence: Permanence;
  source: string;
  sourceExcerpt: string | null;
  uncertainty: string | null;
  status: "pending" | "approved" | "rejected";
  lastObserved: string;
}

export interface AdvicePreferences {
  directness: "direct" | "balanced" | "gentle";
  length: "concise" | "balanced" | "detailed";
  stance: "challenge" | "balanced" | "reassure";
  style: "practical" | "balanced" | "philosophical";
  evidence: "evidence_heavy" | "balanced" | "intuitive";
  horizon: "short_term" | "balanced" | "long_term";
}

// ------------------------------------------------------------------ knowledge DTOs
export interface KnowledgeSourceDTO {
  id: string;
  manifestId: string | null;
  title: string;
  author: string | null;
  category: string;
  sourceType: string;
  visibility: Visibility;
  sourceUrl: string | null;
  license: string | null;
  provenance: string | null;
  publicationYear: number | null;
  authority: number;
  reliabilityNotes: string | null;
  acquisitionStatus: "pending" | "downloaded" | "available" | "needs_upload" | "failed";
  ingestionStatus: "not_ingested" | "queued" | "ingesting" | "ingested" | "partial" | "failed";
  priority: number;
  notes: string | null;
  description: string | null;
  lastError: string | null;
  lastIndexedAt: string | null;
  documentCount: number;
  chunkCount: number;
  embeddedChunkCount: number;
  /** Reading-list tier: 1 core · 2 extended · 3 deep (null for your own uploads). */
  tier?: number | null;
  /** Catalogue entries: the file name that will be matched automatically when dropped into knowledge/sources/. */
  expectedFilename?: string | null;
  /** Repo-relative path of the dropped file backing this source, if any. */
  localPath?: string | null;
  editionNote?: string | null;
  /** false ⇒ excluded from retrieval/search (nothing deleted). */
  enabled?: boolean;
  /** Soft-deleted (undo window): hidden everywhere until restored or purged. */
  deletedAt?: string | null;
  /** The watched file disappeared from knowledge/sources; the index is kept until you remove it. */
  fileMissing?: boolean;
  /** Chunks carry an LLM-written situating prefix (contextual retrieval). */
  contextual?: boolean;
  /** Version of the indexed document (bumped when a changed file replaces it). */
  version?: number;
  tokenCount?: number;
  /** Estimated cost (USD) of embedding this source's chunks at current embedding prices. */
  embedCostUsd?: number;
  /** Passages flagged as reading like instructions aimed at an AI. */
  suspiciousChunks?: number;
  /** Chunks whose vector is missing or was made by a different embedding model than the current one. */
  staleEmbeddings?: number;
  /** Probably another edition of this work (preferred copy), or null. */
  duplicateOf?: { id: string; title: string } | null;
  /** A one-line explanation + fix for a failed/partial source, derived from the error. */
  hint?: string | null;
  /** Progress of the running/queued ingestion job (0..1) and its stage, or null when idle. */
  indexing?: { progress: number; stage: string | null; status: string } | null;
}

export interface KnowledgeSearchHit {
  chunkId: string;
  sourceId: string;
  documentId: string;
  title: string;
  author: string | null;
  chapter: string | null;
  section: string | null;
  visibility: Visibility;
  content: string;
  vectorScore: number | null;
  lexicalScore: number | null;
  rerankScore: number | null;
  score: number;
}

// ------------------------------------------------------------------ SSE events for POST /api/chat
export type ChatStage = "analyzing" | "retrieving" | "reranking" | "researching" | "generating" | "saving";

export type ChatStreamEvent =
  | { type: "meta"; conversationId: string; userMessageId: string; assistantMessageId: string; requestId: string }
  | { type: "status"; stage: ChatStage; detail?: string }
  | { type: "analysis"; analysis: QueryAnalysis }
  | { type: "evidence"; items: EvidenceItem[] }
  | { type: "tool"; tool: ToolActivity }
  | { type: "web_source"; source: WebSource }
  | { type: "delta"; text: string }
  | { type: "title"; title: string }
  | { type: "why"; why: WhyThisAnswer }
  | { type: "memory_candidates"; candidates: MemoryDTO[] }
  | { type: "warning"; code: string; message: string }
  | { type: "debug"; debug: RagDebug }
  | { type: "done"; message: MessageDTO }
  | { type: "error"; code: string; message: string };
