import { z } from "zod";
import { parseQuery, route } from "@/server/http";
import { buildChecklist } from "@/server/rag";

export const dynamic = "force-dynamic";

const Q = z.object({
  tier: z.coerce.number().int().min(1).max(3).optional(),
  category: z.string().max(60).optional(),
  status: z.enum(["ingested", "partial", "failed", "have-file", "missing", "auto-pending"]).optional(),
  q: z.string().max(200).optional(),
});

/** Reading-list progress: summary by tier/category + one row per catalogue entry (have it? ingested? expected file name). */
export const GET = route(async ({ req }) => {
  const f = parseQuery(req, Q);
  const { summary, rows } = await buildChecklist();
  const needle = f.q?.trim().toLowerCase();
  const filtered = rows.filter(
    (r) =>
      (!f.tier || r.tier === f.tier) &&
      (!f.category || r.category === f.category) &&
      (!f.status || r.status === f.status) &&
      (!needle || r.title.toLowerCase().includes(needle) || (r.author ?? "").toLowerCase().includes(needle)),
  );
  return { summary, rows: filtered };
});
