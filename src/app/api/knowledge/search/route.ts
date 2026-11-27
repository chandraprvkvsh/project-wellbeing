import { z } from "zod";
import { parseQuery, route } from "@/server/http";
import { retrieveKnowledge, toSearchHit } from "@/server/rag";
import type { KnowledgeSearchResponse } from "@/shared/api";

export const dynamic = "force-dynamic";

const Q = z.object({
  q: z.string().trim().min(1).max(500),
  limit: z.coerce.number().int().min(1).max(30).default(10),
  category: z.string().max(60).optional(),
  rerank: z.enum(["true", "false"]).default("false"),
});

export const GET = route(async ({ req }): Promise<KnowledgeSearchResponse> => {
  const q = parseQuery(req, Q);
  const started = performance.now();
  const res = await retrieveKnowledge({ query: q.q, limit: q.limit, categories: q.category ? [q.category] : undefined, rerank: q.rerank === "true" });
  return { hits: res.evidence.map(toSearchHit), latencyMs: Math.round(performance.now() - started) };
});
