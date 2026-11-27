import { z } from "zod";
import { route, parseJson } from "@/server/http";
import { rebuildEmbeddings } from "@/server/data";

export const dynamic = "force-dynamic";
const Body = z.object({ scope: z.enum(["all", "personal", "knowledge"]) }).strict();

/** POST /api/data/rebuild-embeddings {scope} → { embedded, warnings } */
export const POST = route(async ({ req }) => rebuildEmbeddings((await parseJson(req, Body)).scope), { rateLimit: 6 });
