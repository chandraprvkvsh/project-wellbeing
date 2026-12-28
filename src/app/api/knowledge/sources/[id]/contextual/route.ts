import { z } from "zod";
import { parseJson, route } from "@/server/http";
import { contextualEstimate, enableContextual } from "@/server/rag";

export const dynamic = "force-dynamic";
const Id = z.string().uuid();

/** Cost estimate for adding contextual retrieval to this source — shown BEFORE anything is spent. */
export const GET = route<{ id: string }>(async ({ params }) => contextualEstimate(Id.parse(params.id)));

/** Turns it on and re-indexes. Requires {"confirm": true} (the UI shows the estimate first). */
export const POST = route<{ id: string }>(
  async ({ req, params }) => {
    await parseJson(req, z.object({ confirm: z.literal(true) }));
    return { jobId: await enableContextual(Id.parse(params.id)) };
  },
  { rateLimit: 10 },
);
