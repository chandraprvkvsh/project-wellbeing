export type ResearchDepth = "quick" | "deep";
export type SourceTier = "primary" | "academic" | "reputable" | "reference" | "company" | "blog" | "community" | "content_farm" | "unknown";
export type AngleKind = "primary" | "recent" | "expert" | "counter" | "general" | "followup";

export interface ResearchInput {
  question: string;
  focus?: string | null;
  depth: ResearchDepth;
}

export interface SearchAngle {
  query: string;
  angle: AngleKind;
}

export interface SourceRecord {
  /** Normalised URL — the dedupe key. */
  id: string;
  /** 1-based index used in annotated findings ("[S3]"). */
  n: number;
  url: string;
  title: string;
  domain: string;
  tier: SourceTier;
  /** 0..1 transparent heuristic (see quality.ts). */
  quality: number;
  qualityReasons: string[];
  /** 0..1 freshness, null when no date could be found. */
  recency: number | null;
  publishedAt: string | null;
  /** Does at least one search answer cite this page? */
  cited: boolean;
  queries: string[];
  snippet?: string;
  retrieval?: "page" | "snippet";
  retrievedAt?: string;
}

export type ClaimConfidence = "high" | "medium" | "low";
export type TimeSensitivity = "stable" | "dated" | "volatile";

export interface Claim {
  id: string;
  text: string;
  /** Registry ids (normalised URLs) of the supporting sources. */
  sourceIds: string[];
  /** Number of DISTINCT domains supporting the claim. */
  agreement: number;
  confidence: ClaimConfidence;
  timeSensitivity: TimeSensitivity;
  /** ISO date (YYYY-MM-DD) the fact refers to / was reported, as stated in the findings; null when unknown. */
  asOf: string | null;
  /** True when the claim is time-sensitive and its best support is old or undated. */
  stale: boolean;
  fromFollowUp?: boolean;
}

export interface Conflict {
  topic: string;
  positions: Array<{ stance: string; claimIds: string[]; sourceIds: string[] }>;
  assessment: string;
}

export interface Dossier {
  question: string;
  asOf: string;
  depth: ResearchDepth;
  queries: string[];
  /** Per-query outcome (for logging/debugging). */
  searches: Array<{ query: string; angle: AngleKind; ok: boolean; error?: string; sourceIds: string[] }>;
  claims: Claim[];
  /** Only the sources the claims/conflicts actually rely on ("cited-only"). */
  sources: SourceRecord[];
  conflicts: Conflict[];
  uncertainties: string[];
  gaps: string[];
  rounds: number;
  /** True when a cap/timeout/failure cut the pipeline short. */
  partial: boolean;
  /** Stages skipped or degraded (e.g. "reflect", "extract_fallback", "query:<n>_failed"). */
  degraded: string[];
  timingsMs: Record<string, number>;
}

export type ResearchResult = { ok: true; dossier: Dossier; cached?: boolean } | { ok: false; error: "web_search_unavailable"; message: string };

export interface ResearchLimits {
  maxInitialQueries: { quick: number; deep: number };
  maxFollowUpQueries: number;
  maxRounds: number;
  overallTimeoutMs: number;
  perSearchTimeoutMs: number;
  /** The critique pass gets its own budget so a slow reflection cannot consume the whole deadline. */
  reflectTimeoutMs: number;
  maxClaims: number;
  maxDossierSources: number;
  maxFindingsCharsPerQuery: number;
}

export const DEFAULT_LIMITS: ResearchLimits = {
  maxInitialQueries: { quick: 2, deep: 4 },
  maxFollowUpQueries: 2,
  maxRounds: 2,
  overallTimeoutMs: 90_000,
  perSearchTimeoutMs: 45_000,
  reflectTimeoutMs: 40_000,
  maxClaims: 14,
  maxDossierSources: 14,
  maxFindingsCharsPerQuery: 6000,
};

/** Jarvis quick (voice) research: one planned search, one extraction, no reflection or follow-up, a short deadline. */
export const QUICK_RESEARCH_LIMITS: Partial<ResearchLimits> = {
  maxInitialQueries: { quick: 1, deep: 1 },
  maxFollowUpQueries: 0,
  maxRounds: 1,
  overallTimeoutMs: 35_000,
  perSearchTimeoutMs: 15_000,
  reflectTimeoutMs: 10_000,
  maxClaims: 6,
  maxDossierSources: 6,
};
