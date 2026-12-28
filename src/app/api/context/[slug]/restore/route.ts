import { z } from "zod";
import { route, parseJson } from "@/server/http";
import { assertSlug, restoreContextVersion } from "@/server/context";

export const dynamic = "force-dynamic";

const Body = z.object({ version: z.number().int().min(1) }).strict();
export const POST = route<{ slug: string }>(async ({ req, params }) => {
  const { version } = await parseJson(req, Body);
  return restoreContextVersion(assertSlug(params.slug), version);
});
