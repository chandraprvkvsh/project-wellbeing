import { embeddingsEnabled } from "@/server/ai/config";
import type { EvidenceItem } from "@/shared/types";
import { LOCAL_USER_ID } from "@/server/config";
import { embedQuery } from "@/server/ai";
import { queryRows, toVectorLiteral } from "@/server/db";
import { logger } from "@/server/log";
import { noteDegraded } from "@/server/util/degrade";
import { orTsQuery } from "@/server/util/fts";

interface Hit {
  key: string; // "s:<summaryId>" | "m:<messageId>"
  conversation_id: string;
  title: string;
  updated_at: Date;
  text: string;
  topic: string | null;
  message_id: string | null;
  summary_id: string | null;
  vec: number | null;
  lex: number | null;
}

const MIN_VECTOR_SIM = 0.3;
/** Isolated questions are never recalled (their conversations get no summaries either; see postProcess in chat.ts). */
const NOT_ISOLATED = "(m.metadata->>'isolated') IS DISTINCT FROM 'true'";

/**
 * Semantic + lexical retrieval over OLD conversations (summaries, topic summaries and original user messages).
 * The current conversation is excluded. Personal evidence type CONVERSATION.
 */
export async function retrieveConversations(input: { query: string; excludeConversationId?: string; limit?: number }): Promise<EvidenceItem[]> {
  const limit = input.limit ?? 5;
  const exclude = input.excludeConversationId ?? "00000000-0000-0000-0000-000000000000";
  const vec = new Map<string, number>();
  if (embeddingsEnabled()) try {
    const v = toVectorLiteral(await embedQuery(input.query));
    const s = await queryRows<{ id: string; sim: number }>(
      `SELECT cs.id, 1 - (e.embedding <=> $2::vector) AS sim FROM conversation_summaries cs
       JOIN embeddings e ON e.owner_type = 'conversation_summary' AND e.owner_id = cs.id
       JOIN conversations c ON c.id = cs.conversation_id
       WHERE c.user_id = $1 AND c.id <> $3 ORDER BY e.embedding <=> $2::vector LIMIT 20`,
      [LOCAL_USER_ID, v, exclude],
    );
    for (const r of s) vec.set(`s:${r.id}`, Number(r.sim));
    const m = await queryRows<{ id: string; sim: number }>(
      `SELECT m.id, 1 - (e.embedding <=> $2::vector) AS sim FROM messages m
       JOIN embeddings e ON e.owner_type = 'message' AND e.owner_id = m.id
       JOIN conversations c ON c.id = m.conversation_id
       WHERE c.user_id = $1 AND c.id <> $3 AND m.role = 'user' AND m.important AND ${NOT_ISOLATED} ORDER BY e.embedding <=> $2::vector LIMIT 20`,
      [LOCAL_USER_ID, v, exclude],
    );
    for (const r of m) vec.set(`m:${r.id}`, Number(r.sim));
  } catch (e) {
    logger().warn({ err: (e as Error).message }, "conversation vector search failed; lexical only");
    noteDegraded("embeddings");
  }
  const tsq = orTsQuery(input.query);
  const lex = new Map<string, number>();
  if (tsq) {
    for (const r of await queryRows<{ id: string; lex: number }>(
      `SELECT cs.id, ts_rank_cd(cs.tsv, to_tsquery('english', $2)) AS lex FROM conversation_summaries cs JOIN conversations c ON c.id = cs.conversation_id
       WHERE c.user_id = $1 AND c.id <> $3 AND cs.kind IN ('conversation','topic') AND cs.tsv @@ to_tsquery('english', $2) ORDER BY lex DESC LIMIT 20`,
      [LOCAL_USER_ID, tsq, exclude],
    )) lex.set(`s:${r.id}`, Number(r.lex));
    for (const r of await queryRows<{ id: string; lex: number }>(
      `SELECT m.id, ts_rank_cd(m.tsv, to_tsquery('english', $2)) AS lex FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.user_id = $1 AND c.id <> $3 AND m.role = 'user' AND ${NOT_ISOLATED} AND m.tsv @@ to_tsquery('english', $2) ORDER BY lex DESC LIMIT 20`,
      [LOCAL_USER_ID, tsq, exclude],
    )) lex.set(`m:${r.id}`, Number(r.lex));
  }
  const keys = [...new Set([...vec.keys(), ...lex.keys()])];
  if (!keys.length) return [];
  const sIds = keys.filter((k) => k.startsWith("s:")).map((k) => k.slice(2));
  const mIds = keys.filter((k) => k.startsWith("m:")).map((k) => k.slice(2));
  const hits: Hit[] = [
    ...(await queryRows<Hit>(
      `SELECT 's:' || cs.id AS key, c.id AS conversation_id, c.title, c.updated_at, cs.content AS text, cs.topic, NULL::uuid AS message_id, cs.id AS summary_id, NULL::float AS vec, NULL::float AS lex
       FROM conversation_summaries cs JOIN conversations c ON c.id = cs.conversation_id WHERE cs.id = ANY($1::uuid[])`,
      [sIds],
    )),
    ...(await queryRows<Hit>(
      `SELECT 'm:' || m.id AS key, c.id AS conversation_id, c.title, c.updated_at, m.content AS text, NULL::text AS topic, m.id AS message_id, NULL::uuid AS summary_id, NULL::float AS vec, NULL::float AS lex
       FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ANY($1::uuid[]) AND m.role = 'user'`,
      [mIds],
    )),
  ];
  const maxLex = Math.max(0.0001, ...lex.values());
  const scored = hits
    .map((h) => {
      const v = vec.get(h.key) ?? null;
      const l = lex.get(h.key) ?? 0;
      if ((v ?? 0) < MIN_VECTOR_SIM && l <= 0) return null;
      const vecN = v === null ? 0 : Math.max(0, Math.min(1, (v - 0.15) / 0.5));
      const relevance = vecN * 0.65 + (l / maxLex) * 0.35;
      const recency = Math.exp(-((Date.now() - h.updated_at.getTime()) / 864e5) / 180);
      return { h, v, relevance, recency, final: relevance * 0.8 + recency * 0.1 + (h.message_id ? 0.1 : 0.05) };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => b.final - a.final);

  // at most one summary-type item and one message item per conversation
  const seen = new Set<string>();
  const out: EvidenceItem[] = [];
  for (const x of scored) {
    const k = `${x.h.conversation_id}:${x.h.message_id ? "m" : "s"}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      id: x.h.message_id ?? x.h.summary_id!,
      label: "",
      type: "CONVERSATION",
      source: { title: x.h.title, conversationId: x.h.conversation_id, messageId: x.h.message_id ?? undefined, visibility: "USER_PRIVATE", domain: x.h.topic },
      content: (x.h.message_id ? "User statement: " : "Model-written summary; not independently verified user facts: ") + (x.h.topic ? `[${x.h.topic}] ` : "") + (x.h.text),
      relevance: Math.round(x.relevance * 1000) / 1000,
      authority: x.h.message_id ? 1 : 0.5,
      recency: Math.round(x.recency * 1000) / 1000,
      personalRelevance: 1,
      confidence: x.h.message_id ? 0.9 : 0.6, // summaries are model-written; direct user messages are first-hand
      scores: { vector: x.v ?? undefined, final: Math.round(x.final * 1000) / 1000 },
    });
    if (out.length >= limit) break;
  }
  return out;
}
