import { z } from "zod";
import { STATEMENT_KINDS } from "@/shared/types";
import { route, parseJson, parseQuery } from "@/server/http";
import { createMemory, listMemories } from "@/server/memory";

export const dynamic = "force-dynamic";

const Q = z.object({
  status: z.enum(["candidate", "active", "disabled", "superseded", "rejected", "all"]).optional(),
  type: z.enum(["episodic", "semantic"]).optional(),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});
export const GET = route(async ({ req }) => {
  const q = parseQuery(req, Q);
  return { memories: await listMemories(q) };
});

const Body = z.object({
  content: z.string().min(1).max(4000),
  type: z.enum(["episodic", "semantic"]).optional(),
  kind: z.enum(STATEMENT_KINDS).optional(),
  domain: z.string().max(40).nullable().optional(),
  permanence: z.enum(["long_term", "medium_term", "temporary"]).optional(),
  importance: z.number().min(0).max(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
  occurredAt: z.string().datetime().nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
}).strict();
export const POST = route(async ({ req }) => createMemory({ ...(await parseJson(req, Body)), source: "manual", userConfirmed: true }));
