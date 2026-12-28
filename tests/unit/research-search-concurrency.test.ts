import { describe, expect, it } from "vitest";
import { runSearches, SEARCH_CONCURRENCY } from "@/server/research/search";

// Public search engines throttle bursts: the planner's 4-6 queries must not all hit them at once.
function fakeAi(state: { inFlight: number; peak: number; order: string[] }, failQuery?: string) {
  return {
    searchWeb: async (req: { query: string }) => {
      state.inFlight++; state.peak = Math.max(state.peak, state.inFlight); state.order.push(req.query);
      await new Promise((r) => setTimeout(r, 15));
      state.inFlight--;
      if (req.query === failQuery) throw new Error("engine said no");
      return { findings: `found ${req.query}`, sources: [{ url: `https://example.org/${req.query}`, title: req.query, domain: "example.org", snippet: "", retrieval: "snippet" as const }] };
    },
  } as never;
}
const angles = (n: number) => Array.from({ length: n }, (_, i) => ({ angle: `a${i}`, query: `q${i}` })) as never;
const opts = { asOf: new Date("2026-01-01"), perSearchTimeoutMs: 5000 };

describe("research search fan-out", () => {
  it("runs at most SEARCH_CONCURRENCY searches at once", async () => {
    const state = { inFlight: 0, peak: 0, order: [] as string[] };
    const out = await runSearches(fakeAi(state), angles(6), opts);
    expect(SEARCH_CONCURRENCY).toBeLessThanOrEqual(2);
    expect(state.peak).toBeLessThanOrEqual(SEARCH_CONCURRENCY);
    expect(out).toHaveLength(6);
  });

  it("keeps results in the order of the angles and isolates a failing query", async () => {
    const state = { inFlight: 0, peak: 0, order: [] as string[] };
    const out = await runSearches(fakeAi(state, "q2"), angles(5), opts);
    expect(out.map((o) => o.angle.query)).toEqual(["q0", "q1", "q2", "q3", "q4"]);
    expect(out.map((o) => o.ok)).toEqual([true, true, false, true, true]);
    expect(out[2].error).toMatch(/engine said no/);
  });

  it("starts each search's timeout only when it gets a slot", async () => {
    const state = { inFlight: 0, peak: 0, order: [] as string[] };
    // 4 searches of ~15ms with a 200ms per-search timeout: queueing must not make later ones time out
    const out = await runSearches(fakeAi(state), angles(4), { ...opts, perSearchTimeoutMs: 200 });
    expect(out.every((o) => o.ok)).toBe(true);
  });
});
