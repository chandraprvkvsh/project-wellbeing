import { z } from "zod";
import { route, parseJson } from "@/server/http";
import { commitCandidates } from "@/server/context";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const Body = z.object({ batchId: z.string().uuid() }).strict();
export const POST = route(async ({ req }) => commitCandidates((await parseJson(req, Body)).batchId));
