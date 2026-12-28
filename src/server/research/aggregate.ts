import type { WebSource } from "@/shared/types";
import type { AngleKind, SearchAngle, SourceRecord } from "@/server/research/types";
import { assessSource, domainOf, extractDate, normalizeUrl, recencyScore } from "@/server/research/quality";

export interface SearchOutcome {
  angle: SearchAngle;
  ok: boolean;
  findings: string;
  sources: WebSource[];
  error?: string;
  ms: number;
}

/** De-duplicated registry of every source seen across all searches, with quality + recency attached. */
export class SourceRegistry {
  private readonly map = new Map<string, SourceRecord>();
  private readonly order: SourceRecord[] = [];
  constructor(private readonly asOf: Date) {}

  add(ws: WebSource): SourceRecord {
    const id = normalizeUrl(ws.url);
    const prev = this.map.get(id);
    if (prev) {
      prev.cited = prev.cited || ws.cited === true;
      if (ws.query && !prev.queries.includes(ws.query)) prev.queries.push(ws.query);
      // a later citation usually carries the real page title and a snippet
      if (ws.title && ws.title !== ws.domain && (prev.title === prev.domain || !prev.title)) prev.title = ws.title;
      if (ws.snippet && !prev.snippet) prev.snippet = ws.snippet;
      if (!prev.publishedAt) {
        const d = extractDate(ws.url, ws.title, ws.snippet);
        if (d) {
          prev.publishedAt = d;
          prev.recency = recencyScore(d, this.asOf);
        }
      }
      return prev;
    }
    const a = assessSource(ws.url, ws.title);
    const publishedAt = extractDate(ws.url, ws.title, ws.snippet);
    const rec: SourceRecord = {
      id,
      n: this.order.length + 1,
      url: ws.url,
      title: ws.title || domainOf(ws.url),
      domain: domainOf(ws.url),
      tier: a.tier,
      quality: a.quality,
      qualityReasons: a.reasons,
      recency: recencyScore(publishedAt, this.asOf),
      publishedAt,
      cited: ws.cited === true,
      queries: ws.query ? [ws.query] : [],
      snippet: ws.snippet,
      retrieval: ws.retrieval,
      retrievedAt: ws.retrievedAt,
    };
    this.map.set(id, rec);
    this.order.push(rec);
    return rec;
  }

  addAll(sources: WebSource[]): void {
    for (const s of sources) this.add(s);
  }
  get(id: string): SourceRecord | undefined {
    return this.map.get(id);
  }
  byNumber(n: number): SourceRecord | undefined {
    return this.order[n - 1];
  }
  get size(): number {
    return this.order.length;
  }
  list(): SourceRecord[] {
    return [...this.order];
  }
  asMap(): Map<string, SourceRecord> {
    return this.map;
  }
}

const MD_LINK = /\(?\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)\)?/g;

/**
 * Replaces inline markdown citations in a search's findings with stable source markers ("[S3]") so the
 * extraction step can tie every claim to registry sources without hallucinating URLs.
 */
export function annotateFindings(findings: string, registry: SourceRegistry, maxChars: number): string {
  const text = findings.replace(MD_LINK, (_m, _label: string, url: string) => {
    const rec = registry.get(normalizeUrl(url));
    return rec ? ` [S${rec.n}]` : "";
  });
  return text.replace(/[ \t]+\n/g, "\n").replace(/ {2,}/g, " ").trim().slice(0, maxChars);
}

export function buildSourceTable(registry: SourceRegistry, only?: Set<number>): string {
  return registry
    .list()
    .filter((s) => !only || only.has(s.n))
    .map((s) => `S${s.n}: ${s.domain} — "${s.title.slice(0, 90)}" [${s.tier}, quality ${s.quality.toFixed(2)}${s.publishedAt ? `, ${s.publishedAt}` : ""}]`)
    .join("\n");
}

/** Used when the LLM extraction step fails: lift cited bullet lines straight from the findings. */
export function fallbackClaimsFromFindings(annotated: string, registry: SourceRegistry): Array<{ text: string; sourceIds: string[] }> {
  const out: Array<{ text: string; sourceIds: string[] }> = [];
  for (const raw of annotated.split(/\n+/)) {
    const line = raw.replace(/^[\s\-*•\d.)]+/, "").trim();
    const ids = [...line.matchAll(/\[S(\d+)\]/g)].map((m) => registry.byNumber(Number(m[1]))?.id).filter((x): x is string => !!x);
    if (line.length < 25 || !ids.length) continue;
    out.push({ text: line.replace(/\s*\[S\d+\]/g, "").trim(), sourceIds: [...new Set(ids)] });
  }
  return out;
}

export const ANGLE_LABEL: Record<AngleKind, string> = {
  primary: "official / primary sources",
  recent: "latest developments",
  expert: "expert / academic analysis",
  counter: "counter-evidence",
  general: "general",
  followup: "follow-up on a gap",
};
