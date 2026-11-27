import { abortable } from '@/server/util/abort';
import { env } from "@/server/config";
import type { AIProvider } from "@/server/ai/provider";
import { logger } from "@/server/log";
import { annotateFindings, fallbackClaimsFromFindings, SourceRegistry, type SearchOutcome } from "@/server/research/aggregate";
import { mergeClaims, rankClaims, scoreClaim, type RawClaim } from "@/server/research/claims";
import { extractClaims, planQueries, reflectOnClaims, type Reflection } from "@/server/research/llm";
import { scrubQuery } from "@/server/research/anonymize";
import { normalizeUrl } from "@/server/research/quality";
import { runSearches } from "@/server/research/search";
import { DEFAULT_LIMITS, type Claim, type Dossier, type ResearchInput, type ResearchLimits, type ResearchResult, type SearchAngle } from "@/server/research/types";

export * from "@/server/research/types";
export { assessSource, normalizeUrl, extractDate, recencyScore } from "@/server/research/quality";
export { scrubQuery } from "@/server/research/anonymize";
export { mergeClaims, scoreClaim, rankClaims } from "@/server/research/claims";
export { renderDossierForModel, dossierToEvidence, dossierToWebSources } from "@/server/research/dossier";

export interface ResearchHooks {
  /** Short, human-readable status ("Planning 3 searches…"). */
  progress?: (summary: string) => void;
}
export interface RunResearchOptions {
  signal?: AbortSignal;
  hooks?: ResearchHooks;
  now?: () => Date;
  limits?: Partial<ResearchLimits>;
  /** Skip the cache (tests, forced refresh). */
  noCache?: boolean;
}

// ---------------------------------------------------------------- cache (15 min, in-process)
const CACHE_TTL_MS = 15 * 60_000;
const CACHE_MAX = 50;
const cache = new Map<string, { at: number; dossier: Dossier }>();
export function clearResearchCache(): void {
  cache.clear();
}
const cacheKey = (i: ResearchInput) => `${i.depth}|${i.question.toLowerCase().replace(/\s+/g, " ").trim()}|${(i.focus ?? "").toLowerCase().trim()}`;

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/**
 * The research pipeline: PLAN → SEARCH (parallel) → AGGREGATE → EXTRACT claims → REFLECT (deep) → optional
 * FOLLOW-UP round → DOSSIER. Hard caps on queries/rounds/time; a timeout returns whatever was gathered.
 */
export async function runResearch(input: ResearchInput, deps: { ai: AIProvider }, opts: RunResearchOptions = {}): Promise<ResearchResult> {
  const defaults = env().AI_PROVIDER === "ollama" ? { ...DEFAULT_LIMITS, maxInitialQueries: { quick: 1, deep: 2 }, maxFollowUpQueries: 1, overallTimeoutMs: env().LOCAL_RESEARCH_TIMEOUT_MS, perSearchTimeoutMs: 30_000, reflectTimeoutMs: 60_000, maxClaims: 6, maxDossierSources: 6, maxFindingsCharsPerQuery: 2500 } : { ...DEFAULT_LIMITS, ...(env().AI_PROVIDER === 'remote' ? { maxFindingsCharsPerQuery: 48000, perSearchTimeoutMs: 75000, reflectTimeoutMs: 120000 } : {}), overallTimeoutMs: env().AI_PROVIDER === "remote" ? env().LOCAL_RESEARCH_TIMEOUT_MS : DEFAULT_LIMITS.overallTimeoutMs };
  const limits: ResearchLimits = { ...defaults, ...opts.limits, maxInitialQueries: { ...defaults.maxInitialQueries, ...opts.limits?.maxInitialQueries } };
  const now = opts.now ?? (() => new Date());
  const asOfDate = now();
  const asOf = asOfDate.toISOString().slice(0, 10);
  const progress = (s: string) => opts.hooks?.progress?.(s);
  const t0 = performance.now();
  const timings: Record<string, number> = {};
  const degraded: string[] = [];
  const stage = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const s = performance.now();
    try {
      return await abortable(fn(), signal);
    } finally {
      timings[name] = Math.round(performance.now() - s);
    }
  };

  if (!opts.noCache) {
    const hit = cache.get(cacheKey(input));
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return { ok: true, dossier: hit.dossier, cached: true };
  }

  // One overall deadline; every stage checks it and degrades to partial results instead of hanging.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("research deadline")), Math.floor(limits.overallTimeoutMs));
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
  const remainingMs = () => limits.overallTimeoutMs - (performance.now() - t0);
  const timedOut = () => deadline.signal.aborted;

  try {
    // ---- PLAN ---------------------------------------------------------------------------------------------------
    progress("Planning searches…");
    const maxQ = limits.maxInitialQueries[input.depth];
    const plan = await stage("plan", () => planQueries(deps.ai, input, { asOf: asOfDate, maxQueries: maxQ, signal }));
    if (plan.scrubbed.length) degraded.push(`privacy_scrubbed:${[...new Set(plan.scrubbed)].join(",")}`);

    // ---- SEARCH -------------------------------------------------------------------------------------------------
    progress(`Searching ${plural(plan.angles.length, "angle")} in parallel…`);
    const registry = new SourceRegistry(asOfDate);
    const outcomes: SearchOutcome[] = await stage("search", () => runSearches(deps.ai, plan.angles, { asOf: asOfDate, signal, perSearchTimeoutMs: limits.perSearchTimeoutMs }));
    outcomes.forEach((o, i) => {
      if (!o.ok) degraded.push(`query_${i + 1}_failed`);
    });
    const good = outcomes.filter((o) => o.ok);
    if (!good.length) {
      return { ok: false, error: "web_search_unavailable", message: timedOut() ? "Web research timed out before any search returned." : `Web search failed for every query (${outcomes.map((o) => o.error).filter(Boolean).join("; ") || "unknown error"}).` };
    }
    for (const o of good) registry.addAll(o.sources);

    // ---- AGGREGATE + EXTRACT ------------------------------------------------------------------------------------
    progress(`Cross-checking ${plural(registry.size, "source")}…`);
    const annotated = new Map<SearchOutcome, string>();
    for (const o of good) annotated.set(o, annotateFindings(o.findings, registry, limits.maxFindingsCharsPerQuery));
    // One extraction call per search, in parallel (each sees only its own findings + the sources it cites); the
    // results are merged and de-duplicated. A failed call only loses that search's claims.
    let raw: RawClaim[] = [];
    const parts = await stage("extract", () => Promise.all(good.map((o) => extractClaims(deps.ai, input, [o], annotated, registry, { asOf: asOfDate, maxClaims: limits.maxClaims, signal }).catch((e) => {
      logger().warn({ err: (e as Error).message }, "claim extraction failed for one search");
      return null;
    })))).catch(() => good.map(() => null));
    if (parts.some((p) => p === null)) degraded.push("extract_partial");
    raw = parts.flatMap((p) => p ?? []);
    if (!raw.length) {
      degraded.push("extract_fallback");
      raw = good.flatMap((o) => fallbackClaimsFromFindings(annotated.get(o) ?? "", registry)).map((c) => ({ ...c, timeSensitivity: "dated" as const, asOf: null }));
    }
    let claims = toClaims(mergeClaims(raw), registry, asOfDate, limits.maxClaims);

    // ---- REFLECT (+ one follow-up round) ------------------------------------------------------------------------
    let reflection: Reflection | null = null;
    let rounds = 1;
    const angles: Array<SearchAngle & { ok: boolean; error?: string; sourceIds: string[] }> = outcomes.map((o) => ({ ...o.angle, ok: o.ok, error: o.error, sourceIds: o.sources.map((s) => registry.get(normalizeUrl(s.url))?.id ?? "").filter(Boolean) }));
    try {
      if (input.depth === "deep" && claims.length && !timedOut() && remainingMs() > 12_000) {
        progress("Checking for gaps…");
        try {
          const reflectSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.floor(Math.min(limits.reflectTimeoutMs, Math.max(5_000, remainingMs() - 5_000))))]);
          reflection = await stage("reflect", () => reflectOnClaims(deps.ai, input, claims, registry, { asOf: asOfDate, maxGaps: limits.maxFollowUpQueries, signal: reflectSignal }));
        } catch (e) {
          degraded.push("reflect");
          logger().warn({ err: (e as Error).message }, "reflection failed; continuing without it");
        }
        if (reflection?.verdict === "needs_followup" && reflection.gaps.length && limits.maxRounds >= 2 && !timedOut() && remainingMs() > 25_000) {
          const gapAngles: SearchAngle[] = reflection.gaps
            .slice(0, limits.maxFollowUpQueries)
            .map((g) => ({ query: scrubQuery(g.query).query, angle: "followup" as const }))
            .filter((a) => a.query.length >= 3);
          if (gapAngles.length) {
            progress(`Following up on ${plural(gapAngles.length, "gap")}…`);
            rounds = 2;
            const extra = await stage("followup", () => runSearches(deps.ai, gapAngles, { asOf: asOfDate, signal, perSearchTimeoutMs: Math.floor(Math.min(limits.perSearchTimeoutMs, Math.max(8_000, remainingMs() - 6_000))) }));
            const extraGood = extra.filter((o) => o.ok);
            extra.forEach((o) => angles.push({ ...o.angle, ok: o.ok, error: o.error, sourceIds: [] }));
            if (extraGood.length && !timedOut()) {
              for (const o of extraGood) registry.addAll(o.sources);
              const ann2 = new Map<SearchOutcome, string>();
              for (const o of extraGood) ann2.set(o, annotateFindings(o.findings, registry, limits.maxFindingsCharsPerQuery));
              try {
                const more = await stage("extract_followup", () => extractClaims(deps.ai, input, extraGood, ann2, registry, { asOf: asOfDate, maxClaims: limits.maxClaims, signal, fromFollowUp: true }));
                claims = toClaims(mergeClaims([...claims.map(toRaw), ...more]), registry, asOfDate, limits.maxClaims);
                // claim ids stay stable: merged claims keep the position of their first appearance, so the
                // conflicts found in round 1 still point at the right claims.
              } catch (e) {
                degraded.push("followup_extract");
                logger().warn({ err: (e as Error).message }, "follow-up extraction failed");
              }
            } else if (!extraGood.length) degraded.push("followup_failed");
          }
        }
      } else if (input.depth === "deep" && claims.length) degraded.push("reflect_skipped_time");
    } catch (e) {
      // Anything unexpected after claims exist must degrade the dossier, never discard it.
      degraded.push("reflect_followup_error");
      logger().warn({ err: (e as Error).message }, "reflect/follow-up stage failed; returning the claims gathered so far");
    }

    if (timedOut()) degraded.push("deadline");

    // ---- DOSSIER ------------------------------------------------------------------------------------------------
    const ranked = rankClaims(claims).slice(0, limits.maxClaims);
    const conflicts = (reflection?.conflicts ?? []).map((c) => ({ ...c, positions: c.positions.map((p) => ({ ...p, claimIds: p.claimIds.filter((id) => ranked.some((r) => r.id === id)) })) })).filter((c) => c.positions.filter((p) => p.claimIds.length).length >= 2);
    const usedIds = new Set<string>([...ranked.flatMap((c) => c.sourceIds), ...conflicts.flatMap((c) => c.positions.flatMap((p) => p.sourceIds))]);
    const sources = registry
      .list()
      .filter((s) => usedIds.has(s.id))
      .sort((a, b) => b.quality - a.quality || (b.recency ?? 0) - (a.recency ?? 0))
      .slice(0, limits.maxDossierSources)
      .map((s) => ({ ...s, cited: true }));
    const keep = new Set(sources.map((s) => s.id));
    const finalClaims = ranked.map((c) => ({ ...c, sourceIds: c.sourceIds.filter((id) => keep.has(id)) })).filter((c) => c.sourceIds.length);

    const uncertainties = [...(reflection?.uncertainties ?? []), ...(reflection?.weakPoints ?? [])].slice(0, 8);
    if (!reflection) {
      const weak = finalClaims.filter((c) => c.confidence === "low" || c.stale).length;
      if (weak) uncertainties.push(`${plural(weak, "claim")} rest on weak, single-source or stale evidence (no reflection pass ran).`);
    }
    const dossier: Dossier = {
      question: input.question,
      asOf,
      depth: input.depth,
      queries: angles.map((a) => a.query),
      searches: angles.map((a) => ({ query: a.query, angle: a.angle, ok: a.ok, error: a.error, sourceIds: a.sourceIds })),
      claims: finalClaims,
      sources,
      conflicts,
      uncertainties,
      gaps: reflection?.verdict === "needs_followup" && rounds === 1 ? reflection.gaps.map((g) => g.query) : [],
      rounds,
      partial: degraded.some((d) => ["reflect", "followup_extract", "extract_fallback", "reflect_skipped_time"].includes(d) || d === "deadline" || d === "extract_partial" || d === "reflect_followup_error" || d.startsWith("query_") || d === "followup_failed" || d === "reflect_skipped_time"),
      degraded,
      timingsMs: { ...timings, total: Math.round(performance.now() - t0) },
    };
    if (!opts.noCache && finalClaims.length && !dossier.partial) {
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
      cache.set(cacheKey(input), { at: Date.now(), dossier });
    }
    return { ok: true, dossier };
  } catch {
    opts.signal?.throwIfAborted();
    return { ok: false, error: "web_search_unavailable", message: "Web research timed out or failed before completion. Please retry." };
  } finally {
    clearTimeout(timer);
  }
}

// ---- helpers --------------------------------------------------------------------------------------------------------
function toClaims(raw: RawClaim[], registry: SourceRegistry, asOf: Date, max: number): Claim[] {
  return raw.slice(0, max * 2).map((r, i) => ({ id: `c${i + 1}`, ...scoreClaim(r, registry.asMap(), asOf) })).filter((c) => c.sourceIds.length);
}
const toRaw = (c: Claim): RawClaim => ({ text: c.text, sourceIds: c.sourceIds, timeSensitivity: c.timeSensitivity, asOf: c.asOf, fromFollowUp: c.fromFollowUp });
