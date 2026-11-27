import type { GlobalSearchResponse } from "@/shared/api";
import { CONTEXT_DOC_SLUGS, CONTEXT_DOC_TITLES, type ContextDocSlug } from "@/shared/types";
import { LOCAL_USER_ID } from "@/server/config";
import { queryRows, toVectorLiteral } from "@/server/db";
import { aiConfigured, embedQuery } from "@/server/ai";
import { hybridSearch } from "@/server/rag";
import { logger } from "@/server/log";

export type SearchType = "conversations" | "memories" | "context" | "knowledge";
export const SEARCH_TYPES: SearchType[] = ["conversations", "memories", "context", "knowledge"];

/** Headline markers are stripped: snippets are plain text (the UI must not treat them as HTML). */
const HL = "StartSel=\u0001, StopSel=\u0002, MaxWords=32, MinWords=12, ShortWord=2, MaxFragments=1";
const plain = (s: string | null | undefined) => (s ?? "").replace(/[\u0001\u0002]/g, "").replace(/\s+/g, " ").trim();
const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
const MIN_VECTOR_SIM = 0.3;

export async function globalSearch(q: string, types: SearchType[] = SEARCH_TYPES, limit = 10): Promise<GlobalSearchResponse> {
  const want = new Set(types);
  const out: GlobalSearchResponse = { conversations: [], memories: [], context: [], knowledge: [] };
  const like = likePattern(q);

  // One query embedding (cached) shared by memories + knowledge; any failure degrades to lexical only.
  let emb: number[] | null = null;
  let vec: string | null = null;
  if ((want.has("memories") || want.has("knowledge")) && aiConfigured() && q.length >= 3) {
    try {
      emb = await embedQuery(q);
      vec = toVectorLiteral(emb);
    } catch (e) {
      logger().warn({ err: (e as Error).message }, "search: embedding unavailable, lexical only");
    }
  }

  await Promise.all([
    want.has("conversations") &&
      (async () => {
        const rows = await queryRows<{ id: string; title: string; snippet: string; updated_at: Date }>(
          `WITH q AS (SELECT websearch_to_tsquery('english', $1) AS tq)
           SELECT c.id, c.title, c.updated_at,
             COALESCE(
               (SELECT ts_headline('english', m.content, q.tq, $4) FROM messages m WHERE m.conversation_id = c.id AND m.tsv @@ q.tq ORDER BY ts_rank(m.tsv, q.tq) DESC LIMIT 1),
               ts_headline('english', COALESCE(c.summary, c.title), q.tq, $4)) AS snippet,
             GREATEST(ts_rank(c.tsv, q.tq) * 2, COALESCE((SELECT max(ts_rank(m.tsv, q.tq)) FROM messages m WHERE m.conversation_id = c.id AND m.tsv @@ q.tq), 0)) AS rank
           FROM conversations c, q
           WHERE c.user_id = $2 AND (c.tsv @@ q.tq OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.tsv @@ q.tq) OR c.title ILIKE $5)
           ORDER BY rank DESC, c.updated_at DESC LIMIT $3`,
          [q, LOCAL_USER_ID, limit, HL, like],
        );
        out.conversations = rows.map((r) => ({ id: r.id, title: r.title, snippet: plain(r.snippet) || r.title, updatedAt: new Date(r.updated_at).toISOString() }));
      })(),

    want.has("memories") &&
      (async () => {
        const seen = new Set<string>();
        const items: GlobalSearchResponse["memories"] = [];
        const lex = await queryRows<{ id: string; content: string; status: GlobalSearchResponse["memories"][number]["status"] }>(
          `SELECT id, content, status FROM memories
           WHERE user_id = $1 AND status IN ('active','candidate','disabled') AND (tsv @@ websearch_to_tsquery('english', $2) OR content ILIKE $4)
           ORDER BY ts_rank(tsv, websearch_to_tsquery('english', $2)) DESC, importance DESC LIMIT $3`,
          [LOCAL_USER_ID, q, limit, like],
        );
        for (const r of lex) {
          seen.add(r.id);
          items.push(r);
        }
        if (vec) {
          const sem = await queryRows<{ id: string; content: string; status: GlobalSearchResponse["memories"][number]["status"] }>(
            `SELECT m.id, m.content, m.status FROM embeddings e JOIN memories m ON m.id = e.owner_id
             WHERE e.owner_type = 'memory' AND m.user_id = $1 AND m.status IN ('active','candidate') AND 1 - (e.embedding <=> $2::vector) >= $4
             ORDER BY e.embedding <=> $2::vector LIMIT $3`,
            [LOCAL_USER_ID, vec, limit, MIN_VECTOR_SIM],
          );
          for (const r of sem) if (!seen.has(r.id)) items.push(r);
        }
        out.memories = items.slice(0, limit);
      })(),

    want.has("context") &&
      (async () => {
        const rows = await queryRows<{ slug: string; snippet: string }>(
          `WITH q AS (SELECT websearch_to_tsquery('english', $1) AS tq)
           SELECT d.domain AS slug, ts_headline('english', d.content, q.tq, $3) AS snippet
           FROM life_context_documents d, q
           WHERE d.user_id = $2 AND (d.tsv @@ q.tq OR d.content ILIKE $5) AND length(trim(d.content)) > 0
           ORDER BY ts_rank(d.tsv, q.tq) DESC LIMIT $4`,
          [q, LOCAL_USER_ID, HL, limit, like],
        );
        out.context = rows
          .filter((r) => (CONTEXT_DOC_SLUGS as readonly string[]).includes(r.slug))
          .map((r) => ({ slug: r.slug as ContextDocSlug, title: CONTEXT_DOC_TITLES[r.slug as ContextDocSlug], snippet: plain(r.snippet) }));
      })(),

    want.has("knowledge") &&
      (async () => {
        // Reuse the RAG module's hybrid (vector + lexical) search; drop vector-only hits below the similarity floor.
        const r = await hybridSearch({ query: q, embedding: emb, limit: limit * 2, mode: emb ? "hybrid" : "lexical" });
        out.knowledge = r.hits
          .filter((h) => h.lexicalScore != null || (h.vectorScore ?? 0) >= MIN_VECTOR_SIM)
          .slice(0, limit)
          .map((h) => ({ chunkId: h.chunkId, sourceId: h.sourceId, title: h.sourceTitle || h.title || "Untitled", snippet: plain(h.content).slice(0, 280) }));
      })(),
  ]);
  return out;
}
