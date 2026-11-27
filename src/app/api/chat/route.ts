import { z } from "zod";
import { parseJson, route, sseResponse } from "@/server/http";
import { runChat } from "@/server/orchestrator";
import { isValidTimezone } from "@/server/util/time";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// The length limit is enforced in runChat (with a message that says what to do instead); this cap only protects the parser.
const ChatRequestSchema = z
  .object({
    conversationId: z.string().uuid().optional(),
    message: z.string().max(1_000_000).optional(),
    regenerate: z.boolean().optional(),
    overrides: z
      .object({ webSearch: z.boolean().optional(), rag: z.boolean().optional(), personalContext: z.boolean().optional(), debug: z.boolean().optional() })
      .strict()
      .optional(),
    // IANA zone from the browser; an unknown value is ignored (falls back to Settings / server zone), never an error
    timezone: z.string().max(64).optional().transform((v) => (v && isValidTimezone(v) ? v : undefined)),
    clientMessageId: z.string().uuid().optional(),
  })
  .strict()
  .refine((v) => v.regenerate || (v.message && v.message.trim().length > 0), { message: "message is required unless regenerate is true", path: ["message"] });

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
