import { z } from "zod";
import { route, parseQuery } from "@/server/http";
import { assertSlug, diffContextVersions } from "@/server/context";

export const dynamic = "force-dynamic";

const Q = z.object({ from: z.coerce.number().int().min(1), to: z.coerce.number().int().min(1) });
export const GET = route<{ slug: string }>(async ({ req, params }) => {
  const { from, to } = parseQuery(req, Q);
  return diffContextVersions(assertSlug(params.slug), from, to);
});
