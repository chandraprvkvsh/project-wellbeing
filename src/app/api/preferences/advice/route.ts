import { z } from "zod";
import { route, parseJson } from "@/server/http";
import { getAdvicePreferences, setAdvicePreferences } from "@/server/context";

export const dynamic = "force-dynamic";

const Body = z
  .object({
    directness: z.enum(["direct", "balanced", "gentle"]),
    length: z.enum(["concise", "balanced", "detailed"]),
    stance: z.enum(["challenge", "balanced", "reassure"]),
    style: z.enum(["practical", "balanced", "philosophical"]),
    evidence: z.enum(["evidence_heavy", "balanced", "intuitive"]),
    horizon: z.enum(["short_term", "balanced", "long_term"]),
  })
  .partial();

export const GET = route(async () => getAdvicePreferences());
export const PUT = route(async ({ req }) => setAdvicePreferences(await parseJson(req, Body)));
