import { z } from "zod";
import { queryOne } from "@/server/db";
import { AppError } from "@/server/errors";
import { route } from "@/server/http";
import { enqueueIngest } from "@/server/rag";

export const dynamic = "force-dynamic";

export const POST = route<{ id: string }>(async ({ params }) => {
  const id = z.string().uuid().parse(params.id);
  const src = await queryOne<{ acquisition_status: string }>("SELECT acquisition_status FROM knowledge_sources WHERE id = $1", [id]);
  if (!src) throw new AppError("not_found", "Knowledge source not found.");
  if (src.acquisition_status === "needs_upload") throw new AppError("conflict", "This is a copyrighted title: upload your own legally obtained copy first.");
  return { jobId: await enqueueIngest(id, "ingest") };
});
