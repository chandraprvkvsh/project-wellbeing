import type { ConversationDTO, MessageDTO, MessageMetadata, MessageRole } from "@/shared/types";
import { LOCAL_USER_ID } from "@/server/config";
import { query, queryOne, queryRows, tx } from "@/server/db";
import { AppError } from "@/server/errors";
import { cleanDeep, cleanText, cleanTitle } from "@/server/util/sanitize";
import { activeAssistantMessageIds } from "@/server/orchestrator/runs";

interface ConversationRow {
  id: string;
  title: string;
  summary: string | null;
  topics: string[];
  starred: boolean;
  archived: boolean;
  created_at: Date;
  updated_at: Date;
  message_count?: string | number;
  snippet?: string | null;
}
interface MessageRow {
  id: string;
  conversation_id: string;
  role: MessageRole;
  content: string;
  status: MessageDTO["status"];
  created_at: Date;
  metadata: MessageMetadata;
  feedback?: "up" | "down" | null;
}

export function toConversationDTO(r: ConversationRow): ConversationDTO {
  return {
    id: r.id,
    title: r.title,
    summary: r.summary,
    topics: r.topics ?? [],
    starred: r.starred,
    archived: r.archived,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    ...(r.message_count !== undefined ? { messageCount: Number(r.message_count) } : {}),
    ...(r.snippet ? { snippet: r.snippet } : {}),
  };
}

export function toMessageDTO(r: MessageRow): MessageDTO {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    role: r.role,
    content: r.content,
    status: r.status,
    createdAt: r.created_at.toISOString(),
    metadata: r.metadata ?? {},
    feedback: r.feedback ?? null,
  };
}

const CONV_COLS = `c.id, c.title, c.summary, c.topics, c.starred, c.archived, c.created_at, c.updated_at,
  (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count`;

export async function createConversation(title?: string): Promise<ConversationDTO> {
  const row = await queryOne<ConversationRow>(
    `INSERT INTO conversations (user_id, title, title_locked) VALUES ($1, COALESCE($2, 'New conversation'), $2 IS NOT NULL)
     RETURNING id, title, summary, topics, starred, archived, created_at, updated_at, 0 AS message_count`,
    [LOCAL_USER_ID, title === undefined ? null : cleanTitle(title) || null],
  );
  return toConversationDTO(row!);
}

export interface ListConversationsOptions {
  q?: string;
  archived?: boolean;
  starred?: boolean;
  limit?: number;
}

export async function listConversations(opts: ListConversationsOptions = {}): Promise<ConversationDTO[]> {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const params: unknown[] = [LOCAL_USER_ID];
  const where: string[] = ["c.user_id = $1"];
  if (opts.archived !== undefined) {
    params.push(opts.archived);
    where.push(`c.archived = $${params.length}`);
  }
  if (opts.starred) where.push("c.starred = true");
  const q = opts.q?.trim();
  if (q) {
    params.push(q);
    const p = params.length;
    // LIKE wildcards typed by the user (% _ \\) are literals, not patterns.
    params.push(q.replace(/[\\%_]/g, "\\$&"));
    const pl = params.length;
    // Match titles/summaries OR any message; also a plain ILIKE on the title so short/partial words still hit.
    where.push(
      `(c.tsv @@ websearch_to_tsquery('english', $${p}) OR c.title ILIKE '%' || $${pl} || '%'
        OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.tsv @@ websearch_to_tsquery('english', $${p})))`,
    );
    params.push(limit);
    const rows = await queryRows<ConversationRow>(
      `SELECT ${CONV_COLS},
         (SELECT ts_headline('english', m.content, websearch_to_tsquery('english', $${p}), 'MaxWords=24,MinWords=8')
            FROM messages m WHERE m.conversation_id = c.id AND m.tsv @@ websearch_to_tsquery('english', $${p})
            ORDER BY m.seq DESC LIMIT 1) AS snippet
       FROM conversations c WHERE ${where.join(" AND ")} ORDER BY c.updated_at DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map(toConversationDTO);
  }
  params.push(limit);
  const rows = await queryRows<ConversationRow>(`SELECT ${CONV_COLS} FROM conversations c WHERE ${where.join(" AND ")} ORDER BY c.updated_at DESC LIMIT $${params.length}`, params);
  return rows.map(toConversationDTO);
}

export async function getConversation(id: string): Promise<ConversationDTO | null> {
  const row = await queryOne<ConversationRow>(`SELECT ${CONV_COLS} FROM conversations c WHERE c.id = $1 AND c.user_id = $2`, [id, LOCAL_USER_ID]);
  return row ? toConversationDTO(row) : null;
}

export async function requireConversation(id: string): Promise<ConversationDTO> {
  const c = await getConversation(id);
  if (!c) throw new AppError("not_found", "Conversation not found.");
  return c;
}

export async function getConversationTitleLocked(id: string): Promise<boolean> {
  const r = await queryOne<{ title_locked: boolean }>("SELECT title_locked FROM conversations WHERE id = $1", [id]);
  return r?.title_locked ?? false;
}

export async function getMessages(conversationId: string, opts: { limit?: number } = {}): Promise<MessageDTO[]> {
  const rows = await queryRows<MessageRow>(
    `SELECT m.id, m.conversation_id, m.role, m.content, m.status, m.created_at, m.metadata, f.rating AS feedback
     FROM messages m LEFT JOIN feedback f ON f.message_id = m.id
     WHERE m.conversation_id = $1 ORDER BY m.seq ASC ${opts.limit ? "LIMIT " + Math.floor(opts.limit) : ""}`,
    [conversationId],
  );
  return rows.map(toMessageDTO);
}

export async function getMessage(id: string): Promise<MessageDTO | null> {
  const r = await queryOne<MessageRow>(
    `SELECT m.id, m.conversation_id, m.role, m.content, m.status, m.created_at, m.metadata, f.rating AS feedback
     FROM messages m LEFT JOIN feedback f ON f.message_id = m.id WHERE m.id = $1`,
    [id],
  );
  return r ? toMessageDTO(r) : null;
}

export async function getConversationWithMessages(id: string): Promise<{ conversation: ConversationDTO; messages: MessageDTO[] } | null> {
  const conversation = await getConversation(id);
  if (!conversation) return null;
  return { conversation, messages: await getMessages(id) };
}

export async function updateConversation(id: string, patch: { title?: string; starred?: boolean; archived?: boolean; summary?: string | null; topics?: string[]; titleFromAi?: boolean }): Promise<ConversationDTO> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const add = (col: string, v: unknown) => {
    params.push(v);
    sets.push(`${col} = $${params.length}`);
  };
  if (patch.title !== undefined) {
    add("title", cleanTitle(patch.title, 200) || "Untitled");
    if (!patch.titleFromAi) add("title_locked", true); // manual rename locks auto-titling
  }
  if (patch.starred !== undefined) add("starred", patch.starred);
  if (patch.archived !== undefined) add("archived", patch.archived);
  if (patch.summary !== undefined) add("summary", patch.summary === null ? null : cleanText(patch.summary));
  if (patch.topics !== undefined) add("topics", patch.topics);
  if (!sets.length) return requireConversation(id);
  params.push(id);
  const res = await query(`UPDATE conversations SET ${sets.join(", ")}, updated_at = now() WHERE id = $${params.length} AND user_id = '${LOCAL_USER_ID}'`, params);
  if (!res.rowCount) throw new AppError("not_found", "Conversation not found.");
  return requireConversation(id);
}

export async function touchConversation(id: string): Promise<void> {
  await query("UPDATE conversations SET updated_at = now() WHERE id = $1", [id]);
}

export async function deleteConversation(id: string): Promise<void> {
  await tx(async (c) => {
    // embeddings.owner_id is polymorphic (no FK): clean the vectors of this conversation's summaries/messages explicitly
    await c.query("DELETE FROM embeddings WHERE owner_type = 'conversation_summary' AND owner_id IN (SELECT id FROM conversation_summaries WHERE conversation_id = $1)", [id]);
    await c.query("DELETE FROM embeddings WHERE owner_type = 'message' AND owner_id IN (SELECT id FROM messages WHERE conversation_id = $1)", [id]);
    const res = await c.query("DELETE FROM conversations WHERE id = $1 AND user_id = $2", [id, LOCAL_USER_ID]);
    if (!res.rowCount) throw new AppError("not_found", "Conversation not found.");
  });
}

export async function addMessage(input: { id?: string; conversationId: string; role: MessageRole; content: string; status?: MessageDTO["status"]; metadata?: MessageMetadata }): Promise<MessageDTO> {
  let row: MessageRow | null;
  try {
    row = await queryOne<MessageRow>(
      `INSERT INTO messages (id, conversation_id, role, content, status, metadata) VALUES (COALESCE($6::uuid, gen_random_uuid()), $1, $2, $3, $4, $5::jsonb)
       RETURNING id, conversation_id, role, content, status, created_at, metadata`,
      [input.conversationId, input.role, cleanText(input.content), input.status ?? "complete", JSON.stringify(cleanDeep(input.metadata ?? {})), input.id ?? null],
    );
  } catch (e) {
    const code = (e as { code?: string })?.code;
    // foreign-key violation: the conversation was deleted while a request for it was in flight
    if (code === "23503") throw new AppError("not_found", "This conversation was deleted.");
    // primary-key violation: the same client-supplied message id was submitted twice
    if (code === "23505") throw new AppError("conflict", "This message was already sent.");
    throw e;
  }
  await touchConversation(input.conversationId);
  return toMessageDTO(row!);
}

/** Updates content/status and *merges* metadata (shallow) so late post-processing never clobbers earlier keys. */
export async function updateMessage(id: string, patch: { content?: string; status?: MessageDTO["status"]; metadata?: Partial<MessageMetadata> }): Promise<MessageDTO | null> {
  const row = await queryOne<MessageRow>(
    `UPDATE messages SET content = COALESCE($2, content), status = COALESCE($3, status), metadata = metadata || COALESCE($4::jsonb, '{}'::jsonb)
     WHERE id = $1 RETURNING id, conversation_id, role, content, status, created_at, metadata`,
    [id, patch.content === undefined ? null : cleanText(patch.content), patch.status ?? null, patch.metadata ? JSON.stringify(cleanDeep(patch.metadata)) : null],
  );
  return row ? toMessageDTO(row) : null;
}

export async function deleteMessage(id: string): Promise<void> {
  await query("DELETE FROM messages WHERE id = $1", [id]);
}

export async function setFeedback(messageId: string, rating: "up" | "down", comment?: string): Promise<void> {
  const exists = await queryOne("SELECT 1 FROM messages WHERE id = $1", [messageId]);
  if (!exists) throw new AppError("not_found", "Message not found.");
  await query(
    `INSERT INTO feedback (message_id, rating, comment) VALUES ($1, $2, $3)
     ON CONFLICT (message_id) DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, created_at = now()`,
    [messageId, rating, comment ?? null],
  );
}

export async function removeFeedback(messageId: string): Promise<void> {
  await query("DELETE FROM feedback WHERE message_id = $1", [messageId]);
}

/**
 * Marks assistant messages stuck in 'streaming' as errored so history stays consistent. A `streaming` row is only
 * legitimate while a run in THIS process owns it (see runs.ts), so anything older than a short grace period that no run
 * owns is a leftover of a crash / kill -9 / dropped connection.
 */
export async function healStaleStreaming(conversationId?: string, opts: { graceSeconds?: number; activeIds?: string[] } = {}): Promise<number> {
  const res = await query(
    `UPDATE messages SET status = 'error', metadata = metadata || '{"error":{"code":"interrupted","message":"This reply was interrupted."}}'::jsonb
     WHERE status = 'streaming' AND created_at < now() - make_interval(secs => $3::int) AND ($1::uuid IS NULL OR conversation_id = $1::uuid)
       AND NOT (id = ANY($2::uuid[]))`,
    [conversationId ?? null, opts.activeIds ?? activeAssistantMessageIds(), opts.graceSeconds ?? 30],
  );
  return res.rowCount ?? 0;
}
