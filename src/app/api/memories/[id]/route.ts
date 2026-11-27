import { z } from "zod";
import { STATEMENT_KINDS } from "@/shared/types";
import { route, parseJson } from "@/server/http";
import { deleteMemory, updateMemory } from "@/server/memory";

export const dynamic = "force-dynamic";

const Id = z.string().uuid();
const Body = z.object({
  content: z.string().min(1).max(4000).optional(),
  kind: z.enum(STATEMENT_KINDS).optional(),
  domain: z.string().max(40).nullable().optional(),
  permanence: z.enum(["long_term", "medium_term", "temporary"]).optional(),
  importance: z.number().min(0).max(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
  occurredAt: z.string().datetime().nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  status: z.enum(["active", "disabled"]).optional(),
}).strict();
export const PATCH = route<{ id: string }>(async ({ req, params }) => updateMemory(Id.parse(params.id), await parseJson(req, Body)));
export const DELETE = route<{ id: string }>(async ({ params }) => {
  await deleteMemory(Id.parse(params.id));
});
