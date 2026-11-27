import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closePool } from "@/server/db";
import { clearResearchCache, dossierToEvidence, renderDossierForModel, runResearch, type ResearchResult } from "@/server/research";
import { makeResearchAI } from "../helpers/research-fakes";

afterAll(() => closePool());
beforeEach(() => clearResearchCache());

const NOW = () => new Date("2026-10-01T12:00:00Z");
const Q = { question: "How has small-business loan availability changed in 2026?", depth: "deep" as const };
const dossierOf = (r: ResearchResult) => {
  if (!r.ok) throw new Error(`expected ok, got ${r.message}`);
  return r.dossier;
};

describe("research pipeline (fake provider)", () => {
  it("quick: plans ≤2 queries, searches in parallel, no reflection, claims carry sources + confidence", async () => {
    const { ai, state } = makeResearchAI();
    const progress: string[] = [];
    const d = dossierOf(await runResearch({ ...Q, depth: "quick" }, { ai }, { now: NOW, hooks: { progress: (s) => progress.push(s) } }));
    expect(state.searches).toHaveLength(2); // plan returned 5, quick caps at 2
    expect(state.reflects).toBe(0);
    expect(state.extracts).toBe(2); // one extraction per search, run in parallel
    expect(d.depth).toBe("quick");
    expect(d.rounds).toBe(1);
    expect(d.asOf).toBe("2026-10-01");
    expect(d.claims.length).toBeGreaterThan(0);
    for (const c of d.claims) {
      expect(c.sourceIds.length).toBeGreaterThan(0);
      expect(["high", "medium", "low"]).toContain(c.confidence);
    }
    // cited-only: the uncited SEO page is not in the dossier
    expect(d.sources.some((s) => s.domain === "example-seo.top")).toBe(false);
    expect(d.sources.every((s) => s.cited)).toBe(true);
    // duplicates across the two queries collapse to the same two pages
    expect(new Set(d.sources.map((s) => s.id)).size).toBe(d.sources.length);
    expect(d.sources).toHaveLength(2);
    expect(progress[0]).toMatch(/Planning searches/);
    expect(progress.some((p) => /Searching 2 angles in parallel/.test(p))).toBe(true);
    expect(progress.some((p) => /Cross-checking 3 sources/.test(p))).toBe(true);
    expect(progress.some((p) => /gaps/i.test(p))).toBe(false);
  });

  it("deep: caps initial queries at 4, reflects, reports conflicts, and emits all progress stages", async () => {
    const { ai, state } = makeResearchAI({
      reflect: {
        verdict: "sufficient",
        conflicts: [{ topic: "Seed round size", positions: [{ stance: "Funding is falling", claim_ids: [1] }, { stance: "Round sizes are rising", claim_ids: [2] }], assessment: "Reuters is dated; PitchBook is the better primary source." }],
        uncertainties: ["Q2 data not yet published"],
      },
    });
    const progress: string[] = [];
    const d = dossierOf(await runResearch(Q, { ai }, { now: NOW, hooks: { progress: (s) => progress.push(s) } }));
    expect(state.searches).toHaveLength(4);
    expect(state.reflects).toBe(1);
    expect(d.conflicts).toHaveLength(1);
    expect(d.conflicts[0].positions).toHaveLength(2);
    expect(d.conflicts[0].positions.every((p) => p.sourceIds.length > 0)).toBe(true);
    expect(d.uncertainties).toContain("Q2 data not yet published");
    expect(progress).toEqual(expect.arrayContaining(["Planning searches…", "Searching 4 angles in parallel…", "Checking for gaps…"]));
    expect(progress.some((p) => /Cross-checking \d+ sources/.test(p))).toBe(true);
  });

  it("deep: runs exactly ONE follow-up round for a material gap and merges new claims", async () => {
    const { ai, state } = makeResearchAI({
      pages: (q) => q.includes("follow-up")
        ? [{ url: "https://www.nber.org/papers/w123", title: "NBER working paper", fact: "Teams that plan ahead finish projects 30% more often (2025 study)" }]
        : undefined,
      reflect: { verdict: "needs_followup", gaps: [{ query: "follow-up planning outcomes study", reason: "no outcome data" }, { query: "follow-up second gap", reason: "x" }, { query: "follow-up third gap must be capped", reason: "x" }] },
    });
    const progress: string[] = [];
    const d = dossierOf(await runResearch(Q, { ai }, { now: NOW, hooks: { progress: (s) => progress.push(s) }, noCache: true }));
    expect(d.rounds).toBe(2);
    expect(state.reflects).toBe(1); // never a second reflection
    expect(state.searches.filter((s) => s.includes("follow-up"))).toHaveLength(2); // gaps capped at 2
    expect(progress.some((p) => /Following up on 2 gaps/.test(p))).toBe(true);
    expect(d.claims.some((c) => c.fromFollowUp)).toBe(true);
    expect(d.sources.some((s) => s.domain === "nber.org")).toBe(true);
    expect(d.sources.find((s) => s.domain === "nber.org")!.tier).toBe("academic");
  });

  it("uses the date a claim says its data refers to, so undated sources do not make fresh facts 'stale'", async () => {
    const stale = dossierOf(await runResearch({ ...Q, depth: "quick" }, { ai: makeResearchAI().ai }, { now: NOW, noCache: true }));
    const fresh = dossierOf(await runResearch({ ...Q, depth: "quick" }, { ai: makeResearchAI({ claimAsOf: "2026-09-10" }).ai }, { now: NOW, noCache: true }));
    expect(fresh.claims.every((c) => c.asOf === "2026-09-10")).toBe(true);
    expect(fresh.claims.filter((c) => c.stale).length).toBeLessThanOrEqual(stale.claims.filter((c) => c.stale).length);
    expect(fresh.claims.some((c) => c.stale)).toBe(false);
  });

  it("regression: fractional time budgets never crash the follow-up round (AbortSignal.timeout needs integers)", async () => {
    const { ai, state } = makeResearchAI({ reflect: { verdict: "needs_followup", gaps: [{ query: "follow-up gap about planning", reason: "x" }] } });
    const d = dossierOf(await runResearch(Q, { ai }, { now: NOW, noCache: true, limits: { overallTimeoutMs: 54321.987, perSearchTimeoutMs: 40000.5, reflectTimeoutMs: 20000.25 } }));
    expect(d.rounds).toBe(2);
    expect(state.searches.some((q) => q.includes("follow-up"))).toBe(true);
  });

  it("an unexpected failure in the reflect/follow-up stage returns the claims already gathered", async () => {
    const { ai } = makeResearchAI({ reflect: { verdict: "needs_followup", gaps: [{ query: "follow-up gap", reason: "x" }] } });
    const base = ai.searchWeb!.bind(ai);
    ai.searchWeb = async (req) => {
      if (req.query.includes("follow-up")) throw new TypeError("kaboom");
      return base(req);
    };
    const d = dossierOf(await runResearch(Q, { ai }, { now: NOW, noCache: true }));
    expect(d.claims.length).toBeGreaterThan(0);
    expect(d.degraded.some((x) => x === "followup_failed" || x === "reflect_followup_error")).toBe(true);
  });

  it("isolates a failing query: others still produce a (partial) dossier", async () => {
    const { ai } = makeResearchAI({ failQueries: (q) => q.includes("latest news") });
    const d = dossierOf(await runResearch(Q, { ai }, { now: NOW }));
    expect(d.claims.length).toBeGreaterThan(0);
    expect(d.partial).toBe(true);
    expect(d.degraded.some((x) => x.startsWith("query_"))).toBe(true);
    expect(d.searches.filter((s) => !s.ok)).toHaveLength(1);
  });

  it("returns a clear error when EVERY search fails", async () => {
    const { ai } = makeResearchAI({ failQueries: () => true });
    const r = await runResearch(Q, { ai }, { now: NOW });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe("web_search_unavailable");
      expect(r.message).toMatch(/failed for every query/i);
    }
  });

  it("never hangs: the overall deadline returns an error or partial result quickly", async () => {
    const { ai } = makeResearchAI({ searchDelayMs: 10_000 });
    const t0 = Date.now();
    const r = await runResearch(Q, { ai }, { now: NOW, limits: { overallTimeoutMs: 400, perSearchTimeoutMs: 5_000 } });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(/timed out|failed/i);
  });

  it("falls back to findings when claim extraction fails, and survives a failed reflection", async () => {
    const { ai } = makeResearchAI({ extractThrows: true, reflectThrows: true });
    const d = dossierOf(await runResearch(Q, { ai }, { now: NOW }));
    expect(d.claims.length).toBeGreaterThan(0);
    expect(d.degraded).toEqual(expect.arrayContaining(["extract_fallback", "reflect"]));
    expect(d.conflicts).toEqual([]);
  });

  it("falls back to one scrubbed query when the planner fails; scrubs PII from planned queries", async () => {
    const a = makeResearchAI({ planThrows: true });
    const d1 = dossierOf(await runResearch({ question: "funding trends, email me at bob@example.com about 2026", depth: "quick" }, { ai: a.ai }, { now: NOW }));
    expect(a.state.searches).toHaveLength(1);
    expect(a.state.searches[0]).not.toContain("@");
    expect(d1.degraded.some((x) => x.startsWith("privacy_scrubbed"))).toBe(true);

    const b = makeResearchAI({ plan: [{ query: "funding for jane@acme.io call 415-555-0199 2026", angle: "primary" }] });
    await runResearch({ question: "x ".repeat(10), depth: "quick" }, { ai: b.ai }, { now: NOW });
    expect(b.state.searches[0]).not.toMatch(/@|555/);
  });

  it("caches identical research for 15 minutes (cost control) but not partial/failed runs", async () => {
    const { ai, state } = makeResearchAI();
    const first = await runResearch(Q, { ai }, { now: NOW });
    const n = state.searches.length;
    const second = await runResearch({ ...Q, question: "  How has small-business loan availability changed in 2026?  " }, { ai }, { now: NOW });
    expect(state.searches.length).toBe(n);
    expect(second.ok && second.cached).toBe(true);
    expect(first.ok).toBe(true);
    const flaky = makeResearchAI({ failQueries: (q) => q.includes("latest news") });
    await runResearch({ question: "a different question about venture capital", depth: "deep" }, { ai: flaky.ai }, { now: NOW });
    const before = flaky.state.searches.length;
    await runResearch({ question: "a different question about venture capital", depth: "deep" }, { ai: flaky.ai }, { now: NOW });
    expect(flaky.state.searches.length).toBeGreaterThan(before); // partial result was not cached
  });

  it("renders a label-bearing dossier for the model and WEB evidence for the UI", async () => {
    const { ai } = makeResearchAI();
    const d = dossierOf(await runResearch({ ...Q, depth: "quick" }, { ai }, { now: NOW }));
    const ev = dossierToEvidence(d);
    expect(ev).toHaveLength(d.sources.length);
    for (const e of ev) {
      expect(e.type).toBe("WEB");
      expect(e.id).toMatch(/^https:\/\//);
      expect(e.source.title).not.toBe("");
      expect(e.authority).toBeGreaterThan(0);
      expect(e.content.length).toBeGreaterThan(10);
    }
    const labels = new Map(d.sources.map((s, i) => [s.url, `W${i + 1}`]));
    const out = renderDossierForModel(d, (s) => labels.get(s.url)!) as { claims: Array<{ cite: string[] }>; sources: Array<{ label: string }>; as_of: string; notes: string[] };
    expect(out.as_of).toBe("2026-10-01");
    expect(out.sources.map((s) => s.label)).toEqual(["W1", "W2"]);
    for (const c of out.claims) for (const l of c.cite) expect(out.sources.map((s) => s.label)).toContain(l);
  });
});
