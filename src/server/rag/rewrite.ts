import { z } from "zod";
import { ai, resolveUtilityModel } from "@/server/ai";
import { logger } from "@/server/log";

export type Turn = { role: "user" | "assistant"; content: string };

// Pronouns/phrases that only make sense with earlier turns. Bare demonstratives ("a habit that survives travel") are NOT enough — only in
// the positions where they stand for something already said: sentence start, after an auxiliary ("does that apply"), or after a preposition at the end.
const ANAPHORA = /\b(it|its|they|them|their|he|him|she|her|such|same|former|latter|above|earlier|previously|the (first|second|third|fourth|last|other|next) (one|point|option|book|part|idea|step|chapter)|one of (them|those))\b|^(that|this|those|these)\b|\b(does|do|did|is|are|was|were|can|could|would|should|will) (that|this|those|these)\b|\b(about|of|from|with|in|on|to|for|by|behind) (that|this|those|these)\??\.?$/i;
const CONTINUATION = /^(and|but|so|also|then|what about|how about|why|why not|what if|and what|ok(ay)?[, ]|can you (explain|expand|elaborate)|tell me more|go on|more on|elaborate|give me an example|for example)\b/i;

/** Cheap, free test: is this message probably a follow-up that cannot be searched on its own? */
export function needsRewrite(query: string, recentTurns: Turn[]): boolean {
  if (!recentTurns.length) return false;
  const q = query.trim();
  const words = q.split(/\s+/).filter(Boolean).length;
  if (words === 0) return false;
  if (words <= 3) return true; // "and the second?" / "why?"
  if (words > 22) return false; // long messages carry their own context
  return CONTINUATION.test(q) || (ANAPHORA.test(q) && words <= 14);
}

const Schema = z.object({ standalone: z.string() });

/**
 * Rewrites a conversational follow-up into a standalone search question using the last few turns. One cheap utility call, only when
 * `needsRewrite` says so; any failure returns the original query.
 */
export async function rewriteFollowUp(query: string, recentTurns: Turn[]): Promise<{ query: string; rewritten: boolean }> {
  if (!needsRewrite(query, recentTurns)) return { query, rewritten: false };
  try {
    const turns = recentTurns.slice(-6).map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.content.replace(/\s+/g, " ").slice(0, 500)}`).join("\n");
    const { data } = await ai().generateJSON({
      ...resolveUtilityModel(), purpose: "rag.rewrite", schemaName: "standalone_question", schema: Schema,
      instructions: "Rewrite the user's last message as ONE standalone search question that makes sense without the conversation: resolve pronouns and references (\"it\", \"the second one\") using the earlier turns, keep names and key terms, add no new facts, no more than 40 words. If it is already standalone, return it unchanged.",
      input: `Conversation:\n${turns}\n\nLast user message: ${query}`,
    });
    const out = data.standalone.replace(/\s+/g, " ").trim();
    if (!out || out.length > 400) return { query, rewritten: false };
    return { query: out, rewritten: out.toLowerCase() !== query.trim().toLowerCase() };
  } catch (e) {
    logger().warn({ err: (e as Error).message }, "rag: follow-up rewrite failed; using the original query");
    return { query, rewritten: false };
  }
}
