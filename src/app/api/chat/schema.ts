import { z } from "zod";
import { BudgetSchema } from "@/server/orchestrator/quick-budget";
import { isValidTimezone } from "@/server/util/time";

// The length limit is enforced in runChat (with a message that says what to do instead); this cap only protects the parser.
export const ChatRequestSchema = z
  .object({
    conversationId: z.string().uuid().optional(),
    message: z.string().max(1_000_000).optional(),
    regenerate: z.boolean().optional(),
    overrides: z
      .object({
        webSearch: z.boolean().optional(), rag: z.boolean().optional(), personalContext: z.boolean().optional(), debug: z.boolean().optional(),
        quick: z.boolean().optional(), isolated: z.boolean().optional(),
        // a caller's own, lower limits for a quick request (ignored without `quick`); see quick-budget.ts
        budget: BudgetSchema.optional(),
      })
      .strict()
      .optional(),
    // IANA zone from the browser; an unknown value is ignored (falls back to Settings / server zone), never an error
    timezone: z.string().max(64).optional().transform((v) => (v && isValidTimezone(v) ? v : undefined)),
    clientMessageId: z.string().uuid().optional(),
  })
  .strict()
  .refine((v) => v.regenerate || (v.message && v.message.trim().length > 0), { message: "message is required unless regenerate is true", path: ["message"] })
  // an isolated question starts its own conversation: continuing one would read that conversation's history
  .refine((v) => !(v.overrides?.isolated && (v.conversationId || v.regenerate)), { message: "isolated questions cannot continue or regenerate a conversation", path: ["overrides", "isolated"] });
