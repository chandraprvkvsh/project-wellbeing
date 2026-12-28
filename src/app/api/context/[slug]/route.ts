import { z } from "zod";
import { route, parseJson } from "@/server/http";
import { assertSlug, getContextDoc, listContextVersions, saveContextDoc } from "@/server/context";

export const dynamic = "force-dynamic";

export const GET = route<{ slug: string }>(async ({ params }) => {
  const slug = assertSlug(params.slug);
  return { doc: await getContextDoc(slug), versions: await listContextVersions(slug) };
});

const PutBody = z.object({ content: z.string().max(500_000), changeSummary: z.string().max(300).optional() }).strict();
export const PUT = route<{ slug: string }>(async ({ req, params }) => {
  const slug = assertSlug(params.slug);
  const body = await parseJson(req, PutBody);
  return saveContextDoc(slug, body.content, { source: "manual", changeSummary: body.changeSummary ?? "Edited manually" });
});
