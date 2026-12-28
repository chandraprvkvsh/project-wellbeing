import { AppError } from "@/server/errors";
import { route } from "@/server/http";
import { getChunkPassage } from "@/server/rag";

export const dynamic = "force-dynamic";

export const GET = route<{ id: string }>(async ({ params }) => {
  const chunk = await getChunkPassage(params.id);
  if (!chunk) throw new AppError("not_found", "Passage not found.");
  return chunk;
});
