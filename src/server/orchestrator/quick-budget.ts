import { z } from "zod";
import { env } from "@/server/config";
import type { AIProvider, JsonRequest, StreamRequest, TextRequest, WebSearchRequest } from "@/server/ai/provider";

/**
 * A caller's own budget for one `quick` (voice) request: `overrides.budget` on POST /api/chat. The caller can only
 * LOWER the server's limits (QUICK_MAX_MODEL_CALLS, QUICK_BUDGET_MS), never raise them. Listed as `chat_budget` under
 * `features` in GET /api/health. Ignored unless `overrides.quick` is true.
 */
export const BUDGET_FEATURE = "chat_budget";
export const MIN_ANSWER_WORDS = 30;
export const MAX_ANSWER_WORDS = 600;
/** Quick research is the public question, the plan and one extraction: with analysis and the answer, five calls. */
export const RESEARCH_MIN_CALLS = 5;

export const BudgetSchema = z
  .object({
    maxModelCalls: z.number().int().min(1).max(6).optional(),
    timeMs: z.number().int().min(1000).max(300000).optional(),
    answerWords: z.number().int().min(MIN_ANSWER_WORDS).max(MAX_ANSWER_WORDS).optional(),
  })
  .strict();
export type BudgetInput = z.infer<typeof BudgetSchema>;

export interface QuickBudget {
  maxModelCalls: number;
  timeMs: number;
  /** null: no length limit asked for. */
  answerWords: number | null;
}

const usable = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 1;

/**
 * The limits a quick request runs with: the server's configured maxima, lowered (never raised) by the caller's hint.
 * Re-checks the hint even though the route validated it: runChat has other callers.
 */
export function effectiveQuickBudget(hint?: BudgetInput | null): QuickBudget {
  const e = env();
  const lower = (cap: number, v: unknown) => (usable(v) ? Math.max(1, Math.min(cap, Math.floor(v))) : cap);
  const words = hint?.answerWords;
  return {
    maxModelCalls: lower(e.QUICK_MAX_MODEL_CALLS, hint?.maxModelCalls),
    timeMs: Math.max(1000, lower(e.QUICK_BUDGET_MS, hint?.timeMs)),
    answerWords: usable(words) ? Math.min(MAX_ANSWER_WORDS, Math.max(MIN_ANSWER_WORDS, Math.floor(words))) : null,
  };
}

/**
 * Output-token cap of the answer pass for a word limit. Measured on the LAN model (2026-12-23, 5 questions, 150 words
 * asked): 1.4-1.55 tokens a word and answers of 150-210 words, so 2x cut one answer mid-sentence; 2.5x leaves room.
 */
export const answerTokens = (words: number) => Math.ceil(words * 2.5);
export const answerLengthInstruction = (words: number) => `\n\nAnswer in at most ${words} words. Prefer a few short paragraphs over long lists, and finish well inside the limit.`;

export class ModelCallBudgetExceeded extends Error {
  constructor(readonly limit: number) {
    super(`quick request used its ${limit} model call${limit === 1 ? "" : "s"}`);
    this.name = "ModelCallBudgetExceeded";
  }
}

/**
 * Wraps a provider so every model call of this request is counted; the call that would pass `limit` runs `onExceeded`
 * (which aborts the run) and throws instead of reaching the model. A JSON call's internal repair attempt
 * (generateJSON -> second generateText) counts as another call. Web search counts only where it is a model call
 * (the hosted search tool), not SearXNG (remote provider, secure mode).
 */
export function countModelCalls(p: AIProvider, limit: number, onExceeded: (e: ModelCallBudgetExceeded) => void): { provider: AIProvider; used: () => number } {
  let used = 0;
  const take = () => {
    if (used >= limit) {
      const err = new ModelCallBudgetExceeded(limit);
      onExceeded(err);
      throw err;
    }
    used++;
  };
  // A Proxy (not a copy): the provider's own `this` state stays on the provider, and writes go back to it.
  const view = (overrides: Partial<Record<keyof AIProvider, unknown>>): AIProvider => new Proxy(p, {
    get: (target, key) => (Object.hasOwn(overrides, key) ? overrides[key as keyof AIProvider] : Reflect.get(target, key, target)),
    set: (target, key, value) => Reflect.set(target, key, value, target),
  });
  const wrapped: AIProvider = view({
    // async: a refused call is a rejected promise, never a synchronous throw
    generateText: async (req: TextRequest) => { take(); return p.generateText.call(wrapped, req); },
    generateJSON: async <T>(req: JsonRequest<T>) => {
      take();
      // the first generateText inside this JSON call is the call just counted; any further one is a repair attempt
      let first = true;
      const inner: AIProvider = view({
        generateText: async (r: TextRequest) => { if (first) first = false; else take(); return p.generateText.call(inner, r); },
        generateJSON: wrapped.generateJSON, stream: wrapped.stream, searchWeb: wrapped.searchWeb,
      });
      return p.generateJSON.call(inner, req);
    },
    stream: async function* (req: StreamRequest) { take(); yield* p.stream.call(wrapped, req); },
    searchWeb: async (req: WebSearchRequest) => {
      if (p.name !== "remote" && !env().SECURE_MODE) take();
      return p.searchWeb.call(wrapped, req);
    },
  });
  return { provider: wrapped, used: () => used };
}
