import { parseJson, route, sseResponse } from "@/server/http";
import { runChat } from "@/server/orchestrator";
import { ChatRequestSchema } from "./schema";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** POST /api/chat — streams ChatStreamEvent JSON as server-sent events (see src/shared/types.ts). */
export const POST = route(
  async ({ req, requestId }) => {
    const body = await parseJson(req, ChatRequestSchema, { maxBytes: 4 * 1024 * 1024 });
    const input = { ...body, message: body.message ?? "" };
    return sseResponse(async (send, signal) => {
      // the client closing the connection aborts `signal`; runChat then marks the reply cancelled
      await runChat(input, send, signal, requestId);
    }, requestId);
  },
  { rateLimit: 60 },
);
