import { z } from "zod";
import { parseJson, route } from "@/server/http";
import { bulkSourceAction } from "@/server/rag";

export const dynamic = "force-dynamic";

const Body = z.object({ ids: z.array(z.string().uuid()).min(1).max(500), action: z.enum(["enable", "disable", "reindex", "delete", "restore"]) });

export const POST = route(async ({ req }) => {
  const b = await parseJson(req, Body);
  return bulkSourceAction(b.ids, b.action);
}, { rateLimit: 20 });
