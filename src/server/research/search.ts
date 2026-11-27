import type { AIProvider } from "@/server/ai/provider";
import { resolveUtilityModel } from "@/server/ai/config";
import { AppError } from "@/server/errors";
import { logger } from "@/server/log";
import { loadPrompt, renderTemplate } from "@/server/prompts";
import type { SearchOutcome } from "@/server/research/aggregate";
import type { SearchAngle } from "@/server/research/types";

/** Public search engines throttle bursts ("too many requests", CAPTCHAs), so only a few searches run at once. */
export const SEARCH_CONCURRENCY = 2;

/** Order-preserving map with a bounded number of workers; fn must not throw. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

/** Runs the searches with bounded concurrency. One failing/slow query never sinks the others; each has its own timeout,
 *  which starts when the search gets a slot (queued searches must not time out while waiting). */
export async function runSearches(ai: AIProvider, angles: SearchAngle[], opts: { asOf: Date; signal?: AbortSignal; perSearchTimeoutMs: number }): Promise<SearchOutcome[]> {
  const instructions = renderTemplate(await loadPrompt("research-search"), { today: opts.asOf.toISOString().slice(0, 10) });
  const util = resolveUtilityModel();
  return mapLimit(
    angles, SEARCH_CONCURRENCY, async (angle): Promise<SearchOutcome> => {
      const t0 = performance.now();
      const timeout = AbortSignal.timeout(Math.max(1, Math.floor(opts.perSearchTimeoutMs))); // must be an integer
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      try {
        const r = await ai.searchWeb({ query: angle.query, instructions, model: util.model, reasoningEffort: "low", signal, purpose: `research_search_${angle.angle}`, maxOutputTokens: 4000 });
        const sources = r.sources.map((s) => ({ ...s, query: angle.query }));
        return { angle, ok: r.findings.trim().length > 0 || sources.length > 0, findings: r.findings, sources, ms: Math.round(performance.now() - t0), error: r.findings.trim() || sources.length ? undefined : "empty result" };
      } catch (e) {
        const msg = timeout.aborted ? "timed out" : e instanceof AppError ? e.message : (e as Error).message;
        logger().warn({ angle: angle.angle, err: msg }, "research search failed");
        return { angle, ok: false, findings: "", sources: [], error: msg, ms: Math.round(performance.now() - t0) };
      }
    },
  );
}
