import { z } from "zod";
import { route, parseQuery } from "@/server/http";
import { SEARCH_TYPES, globalSearch, type SearchType } from "@/server/data";

export const dynamic = "force-dynamic";

const Query = z.object({
  q: z.string().trim().min(1).max(300),
  types: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : SEARCH_TYPES))
    .pipe(z.array(z.enum(["conversations", "memories", "context", "knowledge"]))),
  limit: z.coerce.number().int().min(1).max(25).default(10),
});

/** GET /api/search?q=&types=conversations,memories,context,knowledge&limit= → GlobalSearchResponse */
export const GET = route(async ({ req }) => {
  const { q, types, limit } = parseQuery(req, Query);
  return globalSearch(q, types as SearchType[], limit);
}, { rateLimit: 90 });
