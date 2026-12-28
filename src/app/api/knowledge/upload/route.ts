import { z } from "zod";
import { AppError } from "@/server/errors";
import { route } from "@/server/http";
import { env } from "@/server/config";
import { attachUploadToSource, getKnowledgeSource, ingestUpload } from "@/server/rag";

export const dynamic = "force-dynamic";

const Fields = z.object({
  category: z.string().trim().max(60).optional(),
  visibility: z.enum(["PUBLIC", "USER_PRIVATE"]).default("USER_PRIVATE"),
  title: z.string().trim().max(300).optional(),
  author: z.string().trim().max(200).optional(),
  /** Attach the file to this reading-list entry instead of creating a new source. */
  sourceId: z.string().uuid().optional(),
});

export const POST = route(
  async ({ req }) => {
    const limit = env().MAX_UPLOAD_MB * 1024 * 1024;
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > limit + 64 * 1024) throw new AppError("payload_too_large", `File exceeds the ${env().MAX_UPLOAD_MB} MB upload limit.`);
    if (!(req.headers.get("content-type") ?? "").startsWith("multipart/form-data")) throw new AppError("unsupported_media_type", "Send multipart/form-data with a `file` field.");
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) throw new AppError("bad_request", "Missing `file` field.");
    const fields = Fields.parse({
      category: (form.get("category") as string) || undefined,
      visibility: (form.get("visibility") as string) || undefined,
      title: (form.get("title") as string) || undefined,
      author: (form.get("author") as string) || undefined,
      sourceId: (form.get("sourceId") as string) || undefined,
    });
    const buffer = Buffer.from(await file.arrayBuffer());
    if (fields.sourceId) {
      const { jobId, storedAt } = await attachUploadToSource(fields.sourceId, { filename: file.name, buffer, mime: file.type || undefined });
      const detail = await getKnowledgeSource(fields.sourceId);
      return { source: detail.source, jobId, duplicate: false, storedAt };
    }
    const { sourceId: _ignored, ...rest } = fields;
    void _ignored;
    const { source, jobId, duplicate } = await ingestUpload({ filename: file.name, buffer, mime: file.type || undefined, ...rest });
    const detail = await getKnowledgeSource(source.id);
    return { source: detail.source, jobId, duplicate };
  },
  { rateLimit: 30 },
);
