import { z } from "zod";
import { parseJson, parseQuery, route } from "@/server/http";
import { deleteKnowledgeSource, getKnowledgeSource, softDeleteSource, updateKnowledgeSource } from "@/server/rag";

export const dynamic = "force-dynamic";
const Id = z.string().uuid();

export const GET = route<{ id: string }>(async ({ params }) => getKnowledgeSource(Id.parse(params.id)));

const Patch = z
  .object({
    title: z.string().trim().min(1).max(300),
    author: z.string().trim().max(200).nullable(),
    category: z.string().trim().min(1).max(60),
    publicationYear: z.number().int().min(-3000).max(2100).nullable(),
    authority: z.number().min(0).max(1),
    notes: z.string().max(2000).nullable(),
    enabled: z.boolean(),
    notDuplicate: z.boolean(),
  })
  .partial()
  .strict();

/** Edit metadata or enable/disable. Title/author/year changes show up in citations immediately. */
export const PATCH = route<{ id: string }>(async ({ req, params }) => {
  const id = Id.parse(params.id);
  await updateKnowledgeSource(id, await parseJson(req, Patch));
  return (await getKnowledgeSource(id)).source;
});

/** Default: soft-delete (hidden at once; undo with POST …/restore within ~60 s, then it is removed for good). `?hard=true` deletes immediately. */
export const DELETE = route<{ id: string }>(async ({ req, params }) => {
  const id = Id.parse(params.id);
  const { hard } = parseQuery(req, z.object({ hard: z.enum(["true", "false"]).optional() }));
  if (hard === "true") await deleteKnowledgeSource(id);
  else await softDeleteSource(id);
});
