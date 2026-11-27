import { z } from "zod";
import { route, parseJson } from "@/server/http";
import { patchCandidate } from "@/server/context";

export const dynamic = "force-dynamic";

const Body = z.object({ statement: z.string().min(1).max(8000).optional(), category: z.string().optional(), status: z.enum(["approved", "rejected", "pending"]).optional() }).strict();
export const PATCH = route<{ id: string }>(async ({ req, params }) => {
  z.string().uuid().parse(params.id);
  return patchCandidate(params.id, await parseJson(req, Body));
});
