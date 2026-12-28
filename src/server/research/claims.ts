import type { Claim, ClaimConfidence, SourceRecord, TimeSensitivity } from "@/server/research/types";
import { recencyScore } from "@/server/research/quality";

const STOP = new Set(["the", "a", "an", "of", "in", "on", "to", "for", "and", "or", "is", "are", "was", "were", "be", "been", "that", "this", "it", "as", "by", "with", "at", "from", "has", "have", "had", "its"]);

export function tokens(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9%$.\s]/g, " ").split(/\s+/).filter((w) => w && !STOP.has(w));
}

export function jaccard(a: string, b: string): number {
  const A = new Set(tokens(a));
  const B = new Set(tokens(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

export interface RawClaim {
  text: string;
  sourceIds: string[];
  timeSensitivity: TimeSensitivity;
  /** ISO date the fact refers to (from the findings), when stated. */
  asOf?: string | null;
  fromFollowUp?: boolean;
}

/** Score a claim from the quality/agreement/recency of its supporting sources (deterministic, explainable). */
export function scoreClaim(raw: RawClaim, registry: Map<string, SourceRecord>, asOf: Date): Omit<Claim, "id"> {
  const srcs = raw.sourceIds.map((id) => registry.get(id)).filter((s): s is SourceRecord => !!s);
  const domains = new Set(srcs.map((s) => s.domain));
  const best = Math.max(0, ...srcs.map((s) => s.quality));
  // Freshness = the best of: when the SOURCE was published (URL/title/snippet) and the date the CLAIM says its data refers to.
  const claimRecency = recencyScore(raw.asOf ?? null, asOf);
  const newest = [...srcs.map((s) => s.recency), claimRecency].filter((r): r is number => r !== null);
  const newestRecency = newest.length ? Math.max(...newest) : null;

  let confidence: ClaimConfidence;
  if (domains.size >= 2 && best >= 0.7) confidence = "high";
  else if (domains.size === 1 && best >= 0.9 && raw.timeSensitivity !== "volatile") confidence = "high";
  else if (domains.size >= 2 || best >= 0.7) confidence = "medium";
  else confidence = "low";
  if (!srcs.length) confidence = "low";
  // A prestigious domain and repeated snippets do not establish that a claim is supported.
  if (srcs.length && srcs.every(s => s.retrieval === 'snippet') && confidence === 'high') confidence = 'medium';

  // Time-sensitive claims need fresh support: downgrade when the freshest source is old or undated.
  const needsFresh = raw.timeSensitivity !== "stable";
  const cutoff = raw.timeSensitivity === "volatile" ? Math.exp(-120 / 365) : Math.exp(-270 / 365);
  const stale = needsFresh && (newestRecency === null || newestRecency < cutoff);
  if (stale && confidence === "high") confidence = "medium";
  else if (stale && confidence === "medium" && newestRecency !== null) confidence = "low";

  return { text: raw.text.trim(), asOf: raw.asOf ?? null, sourceIds: [...new Set(raw.sourceIds)], agreement: domains.size, confidence, timeSensitivity: raw.timeSensitivity, stale, fromFollowUp: raw.fromFollowUp };
}

/** Merge near-duplicate claims (token Jaccard ≥ threshold), unioning their sources. Keeps the longer wording. */
export function mergeClaims(claims: RawClaim[], threshold = 0.72): RawClaim[] {
  const out: RawClaim[] = [];
  for (const c of claims) {
    if (!c.text.trim()) continue;
    const hit = out.find((o) => jaccard(o.text, c.text) >= threshold);
    if (hit) {
      hit.sourceIds = [...new Set([...hit.sourceIds, ...c.sourceIds])];
      if (c.text.length > hit.text.length) hit.text = c.text;
      if (c.asOf && (!hit.asOf || c.asOf > hit.asOf)) hit.asOf = c.asOf;
      const rank: Record<TimeSensitivity, number> = { stable: 0, dated: 1, volatile: 2 };
      if (rank[c.timeSensitivity] > rank[hit.timeSensitivity]) hit.timeSensitivity = c.timeSensitivity;
      hit.fromFollowUp = hit.fromFollowUp && c.fromFollowUp;
    } else out.push({ ...c, sourceIds: [...c.sourceIds] });
  }
  return out;
}

const CONF_RANK: Record<ClaimConfidence, number> = { high: 3, medium: 2, low: 1 };

/** Final ordering: confidence, then agreement, then number of sources. */
export function rankClaims(claims: Claim[]): Claim[] {
  return [...claims].sort((a, b) => CONF_RANK[b.confidence] - CONF_RANK[a.confidence] || b.agreement - a.agreement || b.sourceIds.length - a.sourceIds.length);
}
