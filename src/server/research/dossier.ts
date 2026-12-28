import type { EvidenceItem, WebSource } from "@/shared/types";
import type { Claim, Dossier, SourceRecord } from "@/server/research/types";

const CONF_SCORE = { high: 0.85, medium: 0.65, low: 0.4 } as const;

function claimsBySource(d: Dossier): Map<string, Claim[]> {
  const m = new Map<string, Claim[]>();
  for (const c of d.claims) for (const id of c.sourceIds) m.set(id, [...(m.get(id) ?? []), c]);
  return m;
}

/** WEB evidence items (cited-only). `id` is the source URL so later dedupe against web-source events works. */
export function dossierToEvidence(d: Dossier): EvidenceItem[] {
  const by = claimsBySource(d);
  return d.sources.map((s) => {
    const cs = by.get(s.id) ?? [];
    const best = cs.reduce((m, c) => Math.max(m, CONF_SCORE[c.confidence]), 0.4);
    return {
      id: s.url,
      label: "",
      type: "WEB" as const,
      source: { title: s.title, url: s.url, domain: s.domain, publicationYear: s.publishedAt ? Number(s.publishedAt.slice(0, 4)) : null },
      content: (`Retrieval: ${s.retrieval ?? 'unspecified'}. ${cs.map((c) => c.text).join(" • ")}\nSource passage (untrusted): ${s.snippet ?? ''}` || s.title).slice(0, 8000),
      sourcePassage: s.snippet?.slice(0, 12000),
      relevance: Math.min(1, 0.6 + 0.1 * cs.length),
      authority: s.quality,
      recency: s.recency ?? 0.5,
      personalRelevance: 0,
      confidence: best,
    };
  });
}

export function dossierToWebSources(d: Dossier): WebSource[] {
  const by = claimsBySource(d);
  return d.sources.map((s) => ({ url: s.url, title: s.title, domain: s.domain, snippet: (by.get(s.id)?.[0]?.text ?? s.snippet)?.slice(0, 240), cited: true }));
}

/** Compact, label-bearing dossier handed back to the chat model as the tool output. `labelOf` maps source id → "W#". */
export function renderDossierForModel(d: Dossier, labelOf: (s: SourceRecord) => string): Record<string, unknown> {
  const lab = new Map(d.sources.map((s) => [s.id, labelOf(s)]));
  const L = (ids: string[]) => ids.map((i) => lab.get(i)).filter(Boolean);
  const claimLabels = new Map(d.claims.map((c) => [c.id, L(c.sourceIds)]));
  return {
    as_of: d.asOf,
    depth: d.depth,
    partial: d.partial,
    searches_run: d.queries,
    sources: d.sources.map((s) => ({ label: lab.get(s.id), title: s.title, domain: s.domain, type: s.tier, quality: s.quality, published: s.publishedAt, url: s.url, retrieval: s.retrieval ?? 'unspecified', retrieved_at: s.retrievedAt })),
    claims: d.claims.map((c) => ({ claim: c.text, cite: claimLabels.get(c.id), confidence: c.confidence, independent_domains: c.agreement, time_sensitivity: c.timeSensitivity, ...(c.asOf ? { data_as_of: c.asOf } : {}), ...(c.stale ? { stale_or_undated: true } : {}) })),
    conflicts: d.conflicts.map((c) => ({ topic: c.topic, assessment: c.assessment, positions: c.positions.map((p) => ({ stance: p.stance, cite: L(p.sourceIds) })) })),
    uncertainties: d.uncertainties,
    gaps_not_checked: d.gaps,
    notes: [
      "Source scores and distinct domains are heuristics, not proof of truth or independence. Distinguish full-page excerpts from search snippets. Do not claim a snippet-only source was read in full.",
      "Cite web-derived statements with the labels above, e.g. [W2]; never invent labels.",
      "State the as_of date for time-sensitive facts; hedge medium confidence, treat low/stale claims as leads only.",
      ...(d.partial ? ["This research is PARTIAL (a search failed or time ran out) — say so."] : []),
    ],
  };
}
