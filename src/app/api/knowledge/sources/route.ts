import { z } from "zod";
import { parseQuery, route } from "@/server/http";
import { listKnowledgeSources } from "@/server/rag";

export const dynamic = "force-dynamic";

const Q = z.object({
  category: z.string().max(60).optional(),
  visibility: z.enum(["PUBLIC", "USER_PRIVATE"]).optional(),
  q: z.string().max(200).optional(),
  tier: z.coerce.number().int().min(1).max(3).optional(),
  /** ready | indexing | failed | partial | not_indexed | disabled | missing | stale */
  status: z.enum(["ready", "indexing", "failed", "partial", "not_indexed", "disabled", "missing", "stale"]).optional(),
  includeDeleted: z.enum(["true", "false"]).optional(),
});

export const GET = route(async ({ req }) => {
  const q = parseQuery(req, Q);
  return listKnowledgeSources({ ...q, includeDeleted: q.includeDeleted === "true" });
});
