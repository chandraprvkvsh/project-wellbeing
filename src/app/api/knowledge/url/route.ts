import { z } from "zod";
import { AppError } from "@/server/errors";
import { parseJson, route } from "@/server/http";
import { enqueueIngest, getKnowledgeSource, registerUrl } from "@/server/rag";

export const dynamic = "force-dynamic";

const Body = z.object({
  url: z.string().trim().url().max(2000),
  visibility: z.enum(["PUBLIC", "USER_PRIVATE"]).default("PUBLIC"),
  category: z.string().trim().max(60).optional(),
  title: z.string().trim().max(300).optional(),
  author: z.string().trim().max(200).optional(),
});

/** "Add from URL": a public web page / PDF / text. SSRF-safe (no localhost/private networks), robots-aware, size-limited. */
export const POST = route(
  async ({ req }) => {
    const b = await parseJson(req, Body);
    let sourceId: string;
    try {
      sourceId = await registerUrl(b.url, { visibility: b.visibility, category: b.category, title: b.title, author: b.author });
    } catch (e) {
      throw new AppError("bad_request", (e as Error).message);
    }
    const jobId = await enqueueIngest(sourceId, "ingest");
    return { source: (await getKnowledgeSource(sourceId)).source, jobId };
  },
  { rateLimit: 20 },
);
