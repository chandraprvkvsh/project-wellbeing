import { z } from "zod";
import { route } from "@/server/http";
import { getKnowledgeSource, restoreSource } from "@/server/rag";

export const dynamic = "force-dynamic";

/** Undo a delete (within the grace window). */
export const POST = route<{ id: string }>(async ({ params }) => {
  const id = z.string().uuid().parse(params.id);
  await restoreSource(id);
  return (await getKnowledgeSource(id)).source;
});
