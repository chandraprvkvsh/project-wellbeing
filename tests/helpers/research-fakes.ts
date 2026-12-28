import type { WebSource } from "@/shared/types";
import type { AIProvider } from "@/server/ai/provider";
import { AppError } from "@/server/errors";

export interface FakePage {
  url: string;
  title: string;
  /** Bullet text for this page; the fake renders it with an inline markdown citation like the real tool. */
  fact: string;
}

export interface FakeResearchOptions {
  /** query → pages the "search engine" returns. Default: a generic two-page answer. */
  pages?: (query: string) => FakePage[] | undefined;
  failQueries?: (query: string) => boolean;
  searchDelayMs?: number;
  plan?: Array<{ query: string; angle: "primary" | "recent" | "expert" | "counter" | "general" }>;
  planThrows?: boolean;
  /** as_of date the fake extraction attaches to every claim. */
  claimAsOf?: string | null;
  extractThrows?: boolean;
  /** Reflection result; claim ids are 1-based like the prompt ("C1"). */
  reflect?: {
    verdict: "sufficient" | "needs_followup";
    conflicts?: Array<{ topic: string; positions: Array<{ stance: string; claim_ids: number[] }>; assessment: string }>;
    weak_points?: string[];
    uncertainties?: string[];
    gaps?: Array<{ query: string; reason: string }>;
  };
  reflectThrows?: boolean;
}

export interface FakeResearchState {
  searches: string[];
  plans: number;
  extracts: number;
  reflects: number;
  promptsSeen: string[];
}

const host = (u: string) => new URL(u).hostname.replace(/^www\./, "");

export function makeResearchAI(opts: FakeResearchOptions = {}): { ai: AIProvider; state: FakeResearchState } {
  const state: FakeResearchState = { searches: [], plans: 0, extracts: 0, reflects: 0, promptsSeen: [] };
  const defaultPages = (q: string): FakePage[] => [
    { url: "https://www.reuters.com/business/finance/seed-funding-2026-03-12/", title: "Seed funding slows", fact: `Seed funding fell 12% year over year in Q1 2026 (query: ${q})` },
    { url: "https://pitchbook.com/news/reports/q1-2026-venture-monitor", title: "PitchBook-NVCA Venture Monitor Q1 2026", fact: "Median seed round size was $3.4M in Q1 2026" },
  ];
  const ai: AIProvider = {
    name: "fake-research",
    async generateText() {
      return { text: "", usage: {}, model: "fake" };
    },
    async *stream() {
      yield { type: "completed", text: "", usage: {}, model: "fake" };
    },
    async searchWeb(req) {
      state.searches.push(req.query);
      if (opts.searchDelayMs) await new Promise((r, rej) => { const t = setTimeout(r, opts.searchDelayMs); req.signal?.addEventListener("abort", () => { clearTimeout(t); rej(new AppError("bad_request", "Request cancelled.")); }); });
      if (opts.failQueries?.(req.query)) throw new AppError("web_search_unavailable", "Web search is unavailable right now.");
      const pages = opts.pages?.(req.query) ?? defaultPages(req.query);
      const findings = pages.map((p) => `- ${p.fact} ([${host(p.url)}](${p.url}?utm_source=openai)).`).join("\n");
      const sources: WebSource[] = pages.map((p) => ({ url: p.url, title: p.title, domain: host(p.url), query: req.query, cited: true, snippet: p.fact }));
      // an extra consulted-but-uncited page
      sources.push({ url: "https://example-seo.top/best-10-startup-tips", title: "example-seo.top", domain: "example-seo.top", query: req.query, cited: false });
      return { findings, sources, queriesRun: [req.query], usage: {}, model: "fake" };
    },
    async generateJSON(req) {
      const input = typeof req.input === "string" ? req.input : req.input.map((m) => m.content).join("\n");
      state.promptsSeen.push(`${req.schemaName}: ${input.slice(0, 200)}`);
      if (req.schemaName === "research_plan") {
        state.plans++;
        if (opts.planThrows) throw new AppError("internal", "plan failed");
        const queries = opts.plan ?? [
          { query: "startup funding climate 2026 statistics", angle: "primary" as const },
          { query: "latest news venture funding 2026", angle: "recent" as const },
          { query: "founder runway expert analysis", angle: "expert" as const },
          { query: "why startups fail despite funding", angle: "counter" as const },
          { query: "a fifth query that must be capped", angle: "general" as const },
        ];
        return { data: req.schema.parse({ queries }), usage: {}, model: "fake" };
      }
      if (req.schemaName === "research_claims") {
        state.extracts++;
        if (opts.extractThrows) throw new AppError("internal", "extract failed");
        const findings = input.slice(input.indexOf("FINDINGS"));
        const claims: Array<{ text: string; sources: number[]; time_sensitivity: "stable" | "dated" | "volatile"; as_of: string | null }> = [];
        for (const line of findings.split("\n")) {
          const nums = [...line.matchAll(/\[S(\d+)\]/g)].map((m) => Number(m[1]));
          if (!line.startsWith("- ") || !nums.length) continue;
          claims.push({ text: line.slice(2).replace(/\s*\[S\d+\]/g, "").replace(/\.$/, "").trim(), sources: nums, time_sensitivity: "volatile", as_of: opts.claimAsOf ?? null });
        }
        return { data: req.schema.parse({ claims }), usage: {}, model: "fake" };
      }
      if (req.schemaName === "research_reflection") {
        state.reflects++;
        if (opts.reflectThrows) throw new AppError("internal", "reflect failed");
        const r = opts.reflect ?? { verdict: "sufficient" as const };
        return { data: req.schema.parse({ verdict: r.verdict, conflicts: r.conflicts ?? [], weak_points: r.weak_points ?? [], uncertainties: r.uncertainties ?? [], gaps: r.gaps ?? [] }), usage: {}, model: "fake" };
      }
      throw new Error(`unexpected schema ${req.schemaName}`);
    },
  };
  return { ai, state };
}
