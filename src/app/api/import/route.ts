import { route } from "@/server/http";
import { AppError } from "@/server/errors";
import { IMPORT_LIMITS, importExportZip } from "@/server/data";

export const dynamic = "force-dynamic";

/** POST /api/import  multipart/form-data: file (a project-wellbeing export zip) → ImportResponse */
export const POST = route(
  async ({ req }) => {
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > IMPORT_LIMITS.maxZipBytes + 1024 * 1024) throw new AppError("payload_too_large", "Archive is too large.");
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      throw new AppError("bad_request", "Expected multipart/form-data with a zip file in the `file` field.");
    }
    const file = form.get("file");
    if (!(file instanceof File)) throw new AppError("bad_request", "Missing `file` field.");
    if (!file.name.toLowerCase().endsWith(".zip")) throw new AppError("unsupported_media_type", "Only .zip export archives can be imported.");
    if (file.size > IMPORT_LIMITS.maxZipBytes) throw new AppError("payload_too_large", "Archive is too large.");
    const buf = Buffer.from(await file.arrayBuffer());
    if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) throw new AppError("unsupported_media_type", "File is not a zip archive.");
    return importExportZip(buf);
  },
  { rateLimit: 5 },
);
