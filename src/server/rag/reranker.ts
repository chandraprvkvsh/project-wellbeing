import { z } from "zod";
import { ai, resolveUtilityModel } from "@/server/ai";
import { logger } from "@/server/log";
import { loadPrompt } from "@/server/prompts";
import { sha256 } from "@/server/util/hash";
import type { RerankCandidate, RerankResult, Reranker } from "@/server/rag/types";

const STOP = new Set("the a an and or of to in on for with is are was were be been it this that these those i you he she they we my your our their me do does did how what why when where who which should would could can will about from as at by if not no so than then there into over after before more most some any just also very have has had".split(" "));

export function keywords(text: string): string[] {
  const stem = (w: string) => w.replace(/(ing|ed|es|s|ly)$/, "");
  return [...new Set((text.toLowerCase().match(/[a-z0-9']+/g) ?? []).filter((w) => w.length > 2 && !STOP.has(w)).map(stem))];
}

/** Deterministic fallback: query-term coverage, bigram matches, blended with the retrieval signals. No network. */
export class HeuristicReranker implements Reranker {
  readonly name = "heuristic";
  async rerank(query: string, candidates: RerankCandidate[]): Promise<RerankResult[]> {
    const q = keywords(query);
    const qBigrams = new Set<string>();
    const words = query.toLowerCase().match(/[a-z0-9']+/g) ?? [];
    for (let i = 0; i < words.length - 1; i++) if (!STOP.has(words[i]) || !STOP.has(words[i + 1])) qBigrams.add(`${words[i]} ${words[i + 1]}`);
    return candidates.map((c) => {
      const text = `${c.title ?? ""} ${c.text}`.toLowerCase();
      const tokens = new Set(keywords(text));
      const coverage = q.length ? q.filter((k) => tokens.has(k)).length / q.length : 0;
      let bi = 0;
      for (const b of qBigrams) if (text.includes(b)) bi++;
      const bigram = qBigrams.size ? Math.min(1, bi / Math.min(qBigrams.size, 4)) : 0;
      const vec = c.meta?.vectorScore != null ? Math.max(0, Math.min(1, (c.meta.vectorScore - 0.2) / 0.4)) : coverage;
      const lex = c.meta?.lexicalScore ?? coverage;
      const score = Math.max(0, Math.min(1, 0.35 * coverage + 0.15 * bigram + 0.3 * vec + 0.2 * lex));
      return { id: c.id, score, reason: "heuristic" };
    });
  }
}

const ScoresSchema = z.object({ scores: z.array(z.object({ i: z.number().int(), score: z.number() })) });
const cache = new Map<string, { at: number; scores: Map<string, number> }>();
const CACHE_TTL_MS = 10 * 60_000;

/** LLM relevance judge: ONE batched utility-model call scores every candidate 0-10 (cached per query+candidate set). */
export class LLMReranker implements Reranker {
  readonly name = "llm";
  async rerank(query: string, candidates: RerankCandidate[]): Promise<RerankResult[]> {
    if (!candidates.length) return [];
    const key = sha256(`${query}|${candidates.map((c) => c.id).join(",")}`);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return candidates.map((c) => ({ id: c.id, score: hit.scores.get(c.id) ?? 0 }));
    const started = performance.now();
    const passages = candidates.map((c, i) => ({ i, source: c.title ?? "", text: c.text.length > 650 ? c.text.slice(0, 650) + "…" : c.text }));
    const model = resolveUtilityModel();
    const { data } = await ai().generateJSON({
      ...model,
      purpose: "rag.rerank",
      instructions: await loadPrompt("rerank"),
      input: JSON.stringify({ question: query, passages }),
      schemaName: "rerank_scores",
      schema: ScoresSchema,
    });
    const byIndex = new Map(data.scores.map((s) => [s.i, Math.max(0, Math.min(10, s.score)) / 10]));
    const scores = new Map<string, number>();
    candidates.forEach((c, i) => scores.set(c.id, byIndex.get(i) ?? 0));
    if (cache.size > 200) cache.clear();
    cache.set(key, { at: Date.now(), scores });
    logger().info({ candidates: candidates.length, ms: Math.round(performance.now() - started) }, "rag.rerank");
    return candidates.map((c) => ({ id: c.id, score: scores.get(c.id) ?? 0 }));
  }
}

let current: Reranker | undefined;
/** The active reranker (pluggable: swap with setReranker, e.g. for a local cross-encoder). */
export function getReranker(): Reranker {
  return (current ??= new LLMReranker());
}
export function setReranker(r: Reranker | undefined): void {
  current = r;
}
