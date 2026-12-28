import { embedAndStore } from "@/server/ai";
import { query } from "@/server/db";
import { logger } from "@/server/log";
import { loadMessages } from "@/server/conversation-memory/messages";

const SIGNALS = /\b(decid|decision|goal|plan to|planning|afraid|worried|anxious|scared|excited|quit|resign|fired|hired|promot|started|launch|deadline|promise|committed|struggl|important|relationship|marriage|divorce|money|salary|debt|saving|health|diagnos|moving|moved|breakup|argu|conflict|stuck|burn(?:ed|t)? out|i (?:will|want|need|have to|am going to)|my (?:goal|dream|fear|plan))\b/i;
const CONCRETE = /(\$\s?\d|\d+\s?%|\b\d{4}\b|\b(?:monday|tuesday|wednesday|thursday|friday|next (?:week|month|year)|by (?:the )?end of)\b)/i;

/** Deterministic importance scoring of USER messages (free; no LLM call). Returns number newly flagged. */
export async function markImportantMessages(conversationId: string): Promise<number> {
  const msgs = await loadMessages(conversationId);
  const picks = msgs.filter((m) => {
    if (m.role !== "user" || m.content.length < 60) return false;
    let score = 0;
    if (m.content.length >= 240) score++;
    if (m.content.length >= 600) score++;
    if (SIGNALS.test(m.content)) score++;
    if (CONCRETE.test(m.content)) score++;
    return score >= 2;
  });
  if (!picks.length) return 0;
  const fresh = picks.filter((m) => !m.important);
  if (fresh.length) await query("UPDATE messages SET important = true WHERE id = ANY($1::uuid[])", [fresh.map((m) => m.id)]);
  try {
    await embedAndStore(picks.map((m) => ({ ownerType: "message" as const, ownerId: m.id, text: m.content.slice(0, 2000) })));
  } catch (e) {
    logger().warn({ conversationId, err: (e as Error).message }, "important-message embedding failed");
  }
  return fresh.length;
}
