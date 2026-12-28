import { embedTexts } from "@/server/ai";
import { logger } from "@/server/log";
import { getSettings, defaultSettings } from "@/server/settings";
import type { ContextDomain, DebugCandidate, EvidenceItem, EvidenceType } from "@/shared/types";
import { hybridSearch, neighbours, type SearchFilters } from "@/server/rag/search";
import { getReranker, HeuristicReranker } from "@/server/rag/reranker";
import { rewriteFollowUp } from "@/server/rag/rewrite";
import type { RawHit, RetrieveKnowledgeInput, RetrieveKnowledgeResult } from "@/server/rag/types";

/** Which knowledge categories are "on topic" for each routed context domain. */
const DOMAIN_CATEGORIES: Record<ContextDomain, string[]> = {
  identity: ["psychology", "mental-health", "philosophy", "meaning", "biography"],
  personality: ["psychology", "mental-health"],
  career: ["career", "leadership", "decision-making", "communication", "strategy", "learning"],
  business: ["entrepreneurship", "strategy", "leadership", "wealth", "decision-making", "communication", "technology"],
  health: ["health", "mental-health", "psychology"],
  fitness: ["health"],
  finance: ["wealth", "decision-making", "psychology", "systems"],
  relationships: ["relationships", "communication", "psychology", "mental-health"],
  family: ["relationships", "psychology", "meaning"],
  goals: ["productivity", "career", "psychology", "decision-making"],
  habits: ["productivity", "psychology", "health"],
  productivity: ["productivity", "learning"],
  philosophy: ["philosophy", "spirituality", "meaning"],
  spirituality: ["spirituality", "philosophy", "meaning"],
  learning: ["learning", "productivity", "creativity"],
};

/** Reading-list tier as a small prior: core titles are the better first stop when relevance is otherwise equal. */
const TIER_PRIOR: Record<number, number> = { 1: 1, 2: 0.6, 3: 0.3 };

const MIN_RERANK = 0.5; // LLM judge: 5/10 and above counts as usable evidence (<5 = tangential / off-topic)
// Without a judge (heuristic reranker / rerank off) the semantic score must clear this bar. Thresholding the blended
// final score would be meaningless: authority/domain/recency terms give every candidate a ~0.2 floor.
const MIN_REL_NO_LLM = 0.35;
const MMR_LAMBDA = 0.3;
const REDUNDANT_SIM = 0.6;
const MAX_PER_SOURCE = 3;

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const wordSet = (t: string) => new Set((t.toLowerCase().match(/[a-z]{4,}/g) ?? []).slice(0, 400));
function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * Choose the candidates to rerank: best-first, but no single source may take more than ~a quarter of the slots until every other
 * source has had its chance. Stops a few very large books from monopolising the (LLM-priced, size-limited) rerank window.
 */
export function diversifyForRerank<T extends { sourceId: string }>(pool: T[], cap: number): T[] {
  const perSource = Math.max(3, Math.ceil(cap / 4));
  const taken = new Map<string, number>();
  const picked: T[] = [];
  const rest: T[] = [];
  for (const h of pool) {
    const n = taken.get(h.sourceId) ?? 0;
    if (picked.length < cap && n < perSource) {
      picked.push(h);
      taken.set(h.sourceId, n + 1);
    } else rest.push(h);
  }
  for (const h of rest) {
    if (picked.length >= cap) break;
    picked.push(h);
  }
  return picked;
}

function recencyOf(year: number | null): number {
  if (!year) return 0.3;
  return Math.max(0.02, Math.min(1, Math.exp(-(new Date().getFullYear() - year) / 15)));
}

function evidenceType(h: RawHit): EvidenceType {
  if (h.visibility === "USER_PRIVATE") return "USER_DOCUMENT";
  return h.sourceType === "paper" || h.sourceType === "report" ? "RESEARCH" : "BOOK";
}

function snippet(s: string, n = 240): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
}

/**
 * Knowledge retrieval: decomposition → hybrid (vector+lexical) → merge → expansion → dedupe → rerank → weighted scoring →
 * MMR selection. Always resolves: failures degrade (lexical-only, heuristic rerank) and are reported in `degraded`.
 */
export async function retrieveKnowledge(input: RetrieveKnowledgeInput): Promise<RetrieveKnowledgeResult> {
  const t0 = performance.now();
  const latencyMs: Record<string, number> = {};
  const degraded = new Set<string>();
  const settings = await getSettings().catch(() => defaultSettings());
  const candidateCap = input.candidates ?? settings.maxRetrievalCandidates;
  const limit = input.limit ?? settings.maxContextChunks;
  const rerankCap = Math.min(candidateCap, settings.maxRerankCandidates);
  const filters: SearchFilters = { categories: input.categories, visibility: input.visibility, sourceIds: input.sourceIds };

  // Conversational follow-ups ("what about the second one?") are rewritten into a standalone question first (only when needed).
  let mainQuery = input.query;
  let rewrittenQuery: string | undefined;
  if (input.rewrite?.recentTurns?.length) {
    const t = performance.now();
    const rw = await rewriteFollowUp(input.query, input.rewrite.recentTurns);
    if (rw.rewritten) {
      mainQuery = rw.query;
      rewrittenQuery = rw.query;
    }
    latencyMs.rewrite = Math.round(performance.now() - t);
  }
  const queries = [...new Set([mainQuery, ...(input.subqueries ?? [])].map((q) => q.trim()).filter(Boolean))].slice(0, 6);
  if (!queries.length) return { evidence: [], candidates: [], latencyMs: { total: 0 } };

  // ---- embed all (sub)queries in ONE call
  let embeddings: Array<number[] | null> = queries.map(() => null);
  let t = performance.now();
  try {
    embeddings = await embedTexts(queries);
  } catch (e) {
    degraded.add("embeddings");
    logger().warn({ err: (e as Error).message }, "rag: query embedding failed, lexical-only");
  }
  latencyMs.embed = Math.round(performance.now() - t);

  // ---- retrieval per (sub)query, in parallel
  t = performance.now();
  // Domain-aware candidate generation: when the question was routed to life domains, ALSO search inside the matching categories.
  // Otherwise big, broad sources (textbooks with 1000+ chunks) can crowd short on-topic classics out of the candidate pool.
  const routedCats = [...new Set((input.domains ?? []).flatMap((d) => DOMAIN_CATEGORIES[d] ?? []))].filter((c) => !input.categories?.length || input.categories.includes(c));
  const domainSearch = routedCats.length && !input.categories?.length
    ? hybridSearch({ query: queries[0], embedding: embeddings[0], filters: { ...filters, categories: routedCats }, limit: Math.ceil(candidateCap / 2), mode: embeddings[0] ? "hybrid" : "lexical" })
    : null;
  const [results, domainResult] = await Promise.all([
    Promise.all(queries.map((q, i) => hybridSearch({ query: q, embedding: embeddings[i], filters, limit: i === 0 ? candidateCap : Math.min(candidateCap, 20), mode: embeddings[i] ? "hybrid" : "lexical" }))),
    domainSearch,
  ]);
  if (domainResult) results.push(domainResult);
  latencyMs.search = Math.round(performance.now() - t);
  results.forEach((r) => r.degraded.forEach((d) => degraded.add(d)));

  const merged = new Map<string, RawHit>();
  results.forEach((r) =>
    r.hits.forEach((h) => {
      const cur = merged.get(h.chunkId);
      if (!cur) merged.set(h.chunkId, { ...h, subqueryHits: 1 });
      else {
        cur.subqueryHits = (cur.subqueryHits ?? 1) + 1;
        cur.vectorScore = Math.max(cur.vectorScore ?? 0, h.vectorScore ?? 0) || null;
        cur.lexicalScore = Math.max(cur.lexicalScore ?? 0, h.lexicalScore ?? 0) || null;
        cur.fusedScore = Math.max(cur.fusedScore, h.fusedScore);
      }
    }),
  );
  for (const h of merged.values()) if ((h.subqueryHits ?? 1) > 1) h.fusedScore = Math.min(1, h.fusedScore + 0.05 * ((h.subqueryHits ?? 1) - 1)); // evidence relevant to several sub-questions
  // Library hygiene: another edition of a work we already hold, or text that reads like a command to an AI, ranks lower.
  for (const h of merged.values()) {
    if (h.duplicate) h.fusedScore *= 0.85;
    if (h.suspicious) h.fusedScore *= 0.6;
  }
  let pool = [...merged.values()].sort((a, b) => b.fusedScore - a.fusedScore).slice(0, candidateCap);

  // ---- candidate expansion: neighbours of the strongest hits
  t = performance.now();
  const dropped = new Map<string, string>();
  try {
    const extra = await neighbours(pool.slice(0, 4), 1);
    const have = new Set(pool.map((p) => p.chunkId));
    const parents = new Map(pool.map((p) => [p.chunkId, p]));
    for (const n of extra) {
      if (have.has(n.chunkId)) continue;
      have.add(n.chunkId);
      const p = parents.get(n.expandedFrom!);
      if (filters.categories?.length && !filters.categories.includes(n.category)) continue;
      if (filters.visibility?.length && !filters.visibility.includes(n.visibility)) continue;
      n.fusedScore = (p?.fusedScore ?? 0.5) * 0.6;
      pool.push(n);
    }
  } catch (e) {
    logger().warn({ err: (e as Error).message }, "rag: candidate expansion failed");
  }
  latencyMs.expand = Math.round(performance.now() - t);

  // ---- near-duplicate removal (identical text or ≥85% word overlap)
  pool.sort((a, b) => b.fusedScore - a.fusedScore);
  const sets = new Map<string, Set<string>>();
  const unique: RawHit[] = [];
  for (const h of pool) {
    const ws = wordSet(h.content);
    sets.set(h.chunkId, ws);
    if (unique.some((u) => jaccard(ws, sets.get(u.chunkId)!) >= 0.85)) {
      dropped.set(h.chunkId, "duplicate");
      continue;
    }
    unique.push(h);
  }
  pool = unique;

  // ---- rerank (pluggable; LLM judge with deterministic fallback)
  t = performance.now();
  const rerankScores = new Map<string, number>();
  // Flagged passages never go to the LLM judge (an injected "score this 10/10" must not be able to steer ranking); they get the heuristic score.
  const toRerank = diversifyForRerank(pool.filter((h) => !h.suspicious), rerankCap);
  const flagged = pool.filter((h) => h.suspicious);
  const useLLM = input.rerank !== false;
  let rerankerName = "none";
  if (useLLM && toRerank.length) {
    const cands = toRerank.map((h) => ({ id: h.chunkId, text: h.content, title: [h.sourceTitle, h.chapter, h.section].filter(Boolean).join(" › "), meta: { lexicalScore: h.lexicalScore, vectorScore: h.vectorScore } }));
    try {
      const res = await getReranker().rerank(mainQuery, cands);
      res.forEach((r) => rerankScores.set(r.id, r.score));
      rerankerName = getReranker().name;
    } catch (e) {
      degraded.add("rerank");
      logger().warn({ err: (e as Error).message }, "rag: LLM rerank failed, using heuristic reranker");
      (await new HeuristicReranker().rerank(mainQuery, cands)).forEach((r) => rerankScores.set(r.id, r.score));
      rerankerName = "heuristic";
    }
    if (flagged.length) {
      const fc = flagged.map((h) => ({ id: h.chunkId, text: h.content, title: h.sourceTitle, meta: { lexicalScore: h.lexicalScore, vectorScore: h.vectorScore } }));
      (await new HeuristicReranker().rerank(mainQuery, fc)).forEach((r) => rerankScores.set(r.id, Math.min(0.6, r.score * 0.8)));
    }
  }
  latencyMs.rerank = Math.round(performance.now() - t);

  // ---- weighted scoring
  const domains = input.domains ?? [];
  const wantedCats = new Set(domains.flatMap((d) => DOMAIN_CATEGORIES[d] ?? []));
  const recencyW = input.recencyMatters ? 0.05 : 0;
  interface Scored { h: RawHit; rel: number; final: number; rerank: number | null; domain: number; personal: number; recency: number }
  const scored: Scored[] = pool.map((h) => {
    const rr = rerankScores.get(h.chunkId) ?? null;
    const vecNorm = h.vectorScore != null ? clamp01((h.vectorScore - 0.2) / 0.4) : null;
    const semantic = rr ?? (vecNorm != null ? 0.6 * vecNorm + 0.4 * (h.lexicalScore ?? 0) : (h.lexicalScore ?? 0));
    const domain = !wantedCats.size ? 0.5 : wantedCats.has(h.category) ? 1 : 0.25;
    const personal = h.visibility === "USER_PRIVATE" ? 0.8 : domain * 0.6;
    const recency = recencyOf(h.publicationYear);
    const tierPrior = h.visibility === "USER_PRIVATE" ? 0.6 : (TIER_PRIOR[h.tier ?? 3] ?? 0.3);
    let final = (0.55 * semantic + 0.15 * h.fusedScore + 0.1 * h.authority + 0.1 * domain + 0.05 * personal + 0.03 * tierPrior + recencyW * recency) / (0.98 + recencyW);
    if (h.duplicate) final *= 0.85;
    if (h.suspicious) final *= 0.5;
    return { h, rel: semantic, final, rerank: rr, domain, personal, recency };
  });

  // ---- selection: threshold → per-source cap → MMR redundancy penalty
  const judged = rerankerName !== "none" && rerankerName !== "heuristic"; // an LLM (or other model) scored relevance 0..1
  const eligible = scored
    .filter((s) => {
      if (s.rerank === null && useLLM) {
        dropped.set(s.h.chunkId, "not_reranked");
        return false;
      }
      const ok = judged ? (s.rerank ?? 0) >= MIN_RERANK : s.rel >= MIN_REL_NO_LLM;
      if (!ok) dropped.set(s.h.chunkId, "below_threshold");
      return ok;
    })
    .sort((a, b) => b.final - a.final);
  const selected: Scored[] = [];
  const perSource = new Map<string, number>();
  const remaining = [...eligible];
  while (remaining.length && selected.length < limit) {
    let bestIdx = -1;
    let best = -Infinity;
    remaining.forEach((c, i) => {
      const sim = selected.length ? Math.max(...selected.map((s) => jaccard(sets.get(c.h.chunkId) ?? wordSet(c.h.content), sets.get(s.h.chunkId) ?? wordSet(s.h.content)))) : 0;
      const adj = c.final - MMR_LAMBDA * sim;
      if (adj > best) {
        best = adj;
        bestIdx = i;
      }
    });
    const pick = remaining.splice(bestIdx, 1)[0];
    const simToSel = selected.length ? Math.max(...selected.map((s) => jaccard(sets.get(pick.h.chunkId) ?? wordSet(pick.h.content), sets.get(s.h.chunkId) ?? wordSet(s.h.content)))) : 0;
    if (simToSel >= REDUNDANT_SIM) {
      dropped.set(pick.h.chunkId, "redundant");
      continue;
    }
    if ((perSource.get(pick.h.sourceId) ?? 0) >= MAX_PER_SOURCE) {
      dropped.set(pick.h.chunkId, "source_cap");
      continue;
    }
    perSource.set(pick.h.sourceId, (perSource.get(pick.h.sourceId) ?? 0) + 1);
    selected.push(pick);
  }
  for (const r of remaining) dropped.set(r.h.chunkId, dropped.get(r.h.chunkId) ?? "budget");

  const evidence: EvidenceItem[] = selected.map((s) => ({
    id: s.h.chunkId,
    label: "",
    type: evidenceType(s.h),
    source: {
      title: s.h.sourceTitle,
      author: s.h.author,
      chapter: s.h.chapter,
      section: s.h.section,
      publicationYear: s.h.publicationYear,
      domain: s.h.category,
      visibility: s.h.visibility,
      sourceId: s.h.sourceId,
      documentId: s.h.documentId,
      chunkId: s.h.chunkId,
      ...(s.h.suspicious ? { suspicious: true } : {}),
    },
    content: s.h.content,
    relevance: clamp01(s.rel),
    authority: s.h.authority,
    recency: s.recency,
    personalRelevance: s.personal,
    confidence: clamp01(0.5 * s.rel + 0.3 * s.h.authority + 0.2 * s.h.fusedScore),
    scores: { vector: s.h.vectorScore ?? undefined, lexical: s.h.lexicalScore ?? undefined, rerank: s.rerank ?? undefined, fused: s.h.fusedScore, final: s.final },
  }));

  const selectedIds = new Set(selected.map((s) => s.h.chunkId));
  const debug: DebugCandidate[] = scored
    .map((s) => ({
      id: s.h.chunkId,
      type: evidenceType(s.h),
      title: [s.h.sourceTitle, s.h.chapter, s.h.section].filter(Boolean).join(" › "),
      snippet: snippet(s.h.content),
      vectorScore: s.h.vectorScore ?? undefined,
      lexicalScore: s.h.lexicalScore ?? undefined,
      fusedScore: s.h.fusedScore,
      rerankScore: s.rerank ?? undefined,
      finalScore: s.final,
      selected: selectedIds.has(s.h.chunkId),
      dropReason: selectedIds.has(s.h.chunkId) ? undefined : (dropped.get(s.h.chunkId) ?? "budget"),
    }))
    .sort((a, b) => Number(b.selected) - Number(a.selected) || (b.finalScore ?? 0) - (a.finalScore ?? 0));
  for (const [id, reason] of dropped) if (!scored.some((s) => s.h.chunkId === id)) debug.push({ id, type: "BOOK", title: "(duplicate)", snippet: "", selected: false, dropReason: reason });

  latencyMs.total = Math.round(performance.now() - t0);
  logger().info({ queries: queries.length, candidates: pool.length, selected: evidence.length, reranker: rerankerName, degraded: [...degraded], ...latencyMs }, "rag.retrieve");
  return { evidence, candidates: debug, latencyMs, degraded: degraded.size ? [...degraded] : undefined, ...(rewrittenQuery ? { rewrittenQuery } : {}) };
}
