import { z } from "zod";
import { route, parseJson } from "@/server/http";
import { clearVectors } from "@/server/data";

export const dynamic = "force-dynamic";
const Body = z.object({ scope: z.enum(["all", "personal", "knowledge"]) }).strict();

/** POST /api/data/clear-vectors {scope} → { cleared } */
export const POST = route(async ({ req }) => clearVectors((await parseJson(req, Body)).scope), { rateLimit: 6 });
