import { env } from "@/server/config";
import { AppError } from "@/server/errors";
import { Readable } from "node:stream";
import { route } from "@/server/http";
import { buildExportZip } from "@/server/data";

export const dynamic = "force-dynamic";

/** GET /api/export → project-wellbeing-export.zip (streamed). Contains no API keys; embeddings are not included. */
export const GET = route(
  async () => {
    if (env().SECURE_MODE) throw new AppError("forbidden", "Plaintext exports are disabled. Back up the locked encrypted vault volume instead.");
    const { zip } = await buildExportZip();
    const node = zip.generateNodeStream({ streamFiles: true, compression: "DEFLATE" });
    return new Response(Readable.toWeb(node as Readable) as ReadableStream, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": 'attachment; filename="project-wellbeing-export.zip"',
        "Cache-Control": "no-store",
      },
    });
  },
  { rateLimit: 10 },
);
