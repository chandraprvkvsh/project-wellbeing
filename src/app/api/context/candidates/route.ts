import { z } from "zod";
import { route, parseQuery } from "@/server/http";
import { listCandidates } from "@/server/context";

export const dynamic = "force-dynamic";

const Q = z.object({ batchId: z.string().uuid() });
export const GET = route(async ({ req }) => ({ candidates: await listCandidates(parseQuery(req, Q).batchId) }));
