import { z } from "zod";
import { route, parseJson } from "@/server/http";
import { RESET_CONFIRMATION, resetPersonalData } from "@/server/data";

export const dynamic = "force-dynamic";

const Body = z.object({
  confirm: z.literal(RESET_CONFIRMATION, { error: `confirm must be exactly "${RESET_CONFIRMATION}"` }),
  includeKnowledge: z.boolean().optional(),
  keepBackups: z.boolean().optional(),
}).strict();

/** POST /api/data/reset — irreversible; requires the exact confirmation phrase. */
export const POST = route(async ({ req }) => resetPersonalData(await parseJson(req, Body)), { rateLimit: 3 });
