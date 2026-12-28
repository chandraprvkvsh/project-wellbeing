import { z } from "zod";
import { parseQuery, route } from "@/server/http";
import { searchWithinSource } from "@/server/rag";

export const dynamic = "force-dynamic";

const Q = z.object({ q: z.string().trim().min(1).max(500), limit: z.coerce.number().int().min(1).max(15).default(6) });

/** "Test retrieval": search inside ONE source to see what the advisor would find there. */
export const GET = route<{ id: string }>(async ({ req, params }) => {
  const q = parseQuery(req, Q);
  const started = performance.now();
  const r = await searchWithinSource(z.string().uuid().parse(params.id), q.q, q.limit);
  return { ...r, latencyMs: Math.round(performance.now() - started) };
});
