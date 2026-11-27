import { z } from "zod";
import { env } from "@/server/config";
import { AppError } from "@/server/errors";
import { route } from "@/server/http";
import { replaceSourceFile } from "@/server/rag";

export const dynamic = "force-dynamic";

/** multipart/form-data `file`: replaces the file behind this source (new version; the old one stays searchable until the new one is indexed). */
export const POST = route<{ id: string }>(
  async ({ req, params }) => {
    const id = z.string().uuid().parse(params.id);
    const limit = env().MAX_UPLOAD_MB * 1024 * 1024;
    if (Number(req.headers.get("content-length") ?? 0) > limit + 64 * 1024) throw new AppError("payload_too_large", `File exceeds the ${env().MAX_UPLOAD_MB} MB upload limit (drop larger files into knowledge/sources instead).`);
    if (!(req.headers.get("content-type") ?? "").startsWith("multipart/form-data")) throw new AppError("unsupported_media_type", "Send multipart/form-data with a `file` field.");
    const file = (await req.formData()).get("file");
    if (!(file instanceof File)) throw new AppError("bad_request", "Missing `file` field.");
    return replaceSourceFile(id, { filename: file.name, buffer: Buffer.from(await file.arrayBuffer()), mime: file.type || undefined });
  },
  { rateLimit: 20 },
);
