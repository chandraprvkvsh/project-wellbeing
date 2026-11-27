import { z } from "zod";
import type { QueryAnalysis, RagDebug, ContextRoute } from "@/shared/types";
import { queryOne } from "@/server/db";
import { AppError } from "@/server/errors";
import { route } from "@/server/http";

export const dynamic = "force-dynamic";

interface LogRow {
  query: string;
  analysis: QueryAnalysis & { route?: ContextRoute };
  candidates: RagDebug["candidates"];
  selected: string[];
  composition: RagDebug["composition"] & { toolsCalled?: RagDebug["toolsCalled"]; webSearches?: RagDebug["webSearches"] };
  latency_ms: Record<string, number>;
}

/** GET /api/messages/:id/debug — RAG debug payload reconstructed from retrieval_logs. */
export const GET = route<{ id: string }>(async ({ params }): Promise<RagDebug> => {
  if (!z.string().uuid().safeParse(params.id).success) throw new AppError("not_found", "No debug data for this message.");
  const row = await queryOne<LogRow>("SELECT query, analysis, candidates, selected, composition, latency_ms FROM retrieval_logs WHERE message_id = $1 ORDER BY created_at DESC LIMIT 1", [params.id]);
  if (!row) throw new AppError("not_found", "No debug data for this message.");
  const { route: r, ...analysis } = row.analysis;
  const { toolsCalled, webSearches, ...composition } = row.composition;
  return {
    query: row.query,
    analysis: analysis as QueryAnalysis,
    route: r ?? { domains: analysis.domains ?? [], confidence: analysis.domainConfidence ?? 0, reason: analysis.domainReason ?? "" },
    subqueries: analysis.subqueries ?? [],
    candidates: row.candidates,
    selected: row.selected,
    toolsCalled: toolsCalled ?? [],
    webSearches: webSearches ?? [],
    composition,
    latencyMs: row.latency_ms,
  };
});
