import type { ContextDomain, DebugCandidate, EvidenceItem, Visibility } from "@/shared/types";

/** A structural unit of a document: the heading path plus the body text below it. */
export interface DocSection {
  /** Heading stack, e.g. ["BOOK II", "Letter 12"]. Empty for un-headed front matter. */
  path: string[];
  text: string;
}

export interface OutlineEntry {
  level: number;
  title: string;
}

export interface StructuredDocument {
  title: string | null;
  author: string | null;
  year: number | null;
  sections: DocSection[];
  outline: OutlineEntry[];
  charCount: number;
}

export interface DocMeta {
  title: string;
  author?: string | null;
  publicationYear?: number | null;
  docType?: string | null;
}

export interface ChunkMeta {
  title: string;
  author: string | null;
  chapter: string | null;
  section: string | null;
  publicationYear: number | null;
  docType: string | null;
}

export interface Chunk extends ChunkMeta {
  index: number;
  content: string;
  contentHash: string;
  tokenCount: number;
}

/**
 * What gets embedded: a short header (title/author/chapter) + the optional contextual-retrieval prefix + the raw chunk.
 * The raw text stays untouched for display and citations.
 */
export function embeddingText(c: ChunkMeta & { content: string; contextPrefix?: string | null }): string {
  const head = [c.title, c.author, c.chapter, c.section].filter(Boolean).join(" — ");
  const prefix = c.contextPrefix?.trim();
  return [head, prefix, c.content].filter(Boolean).join("\n\n");
}

export type FileFormat = "pdf" | "epub" | "txt" | "md" | "html" | "docx" | "jats";

export interface RawHit {
  chunkId: string;
  documentId: string;
  sourceId: string;
  chunkIndex: number;
  content: string;
  title: string;
  author: string | null;
  chapter: string | null;
  section: string | null;
  publicationYear: number | null;
  docType: string | null;
  visibility: Visibility;
  sourceTitle: string;
  sourceType: string;
  category: string;
  authority: number;
  license: string | null;
  tier: number | null;
  /** The chunk reads like an instruction aimed at an AI (prompt-injection heuristic): still retrievable, de-prioritised. */
  suspicious: boolean;
  /** This source is probably another edition of a work that is already in the library (see duplicate_of). */
  duplicate: boolean;
  vectorScore: number | null; // cosine similarity 0..1
  lexicalScore: number | null; // ts_rank_cd normalised 0..1
  vectorRank: number | null;
  lexicalRank: number | null;
  fusedScore: number; // 0..1
  expandedFrom?: string; // chunk id this neighbour was pulled in for
  subqueryHits?: number;
}

export interface RerankCandidate {
  id: string;
  text: string;
  title?: string;
  meta?: { lexicalScore?: number | null; vectorScore?: number | null };
}
export interface RerankResult {
  id: string;
  /** 0..1 relevance for this query. */
  score: number;
  reason?: string;
}
/** Pluggable reranker. Implementations: LLMReranker (default), HeuristicReranker (offline fallback). */
export interface Reranker {
  readonly name: string;
  rerank(query: string, candidates: RerankCandidate[]): Promise<RerankResult[]>;
}

export interface RetrieveKnowledgeInput {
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
  /**
   * Conversational follow-ups ("what about the second one?"): pass the recent turns and the query is rewritten into a standalone
   * question first — only when it is not already self-contained (one cheap utility call, skipped otherwise).
   */
  rewrite?: { recentTurns: Array<{ role: "user" | "assistant"; content: string }> };
}

export interface RetrieveKnowledgeResult {
  evidence: EvidenceItem[];
  candidates: DebugCandidate[];
  latencyMs: Record<string, number>;
  degraded?: string[];
  /** Set when a follow-up was rewritten into a standalone query. */
  rewrittenQuery?: string;
}
