-- Hardening: race-proof uniqueness (idempotency without advisory locks), orphan cleanup, and indexes for retention pruning.
-- Every statement is idempotent / safe to run on a database that already holds real data.

-- ---------------------------------------------------------------- memories: no duplicate live memories
-- Exact-duplicate (case/space-insensitive) active/candidate memories: keep the oldest, mark the rest rejected
-- (never deleted — the audit trail and the user's own edits stay recoverable from the Memories page).
WITH ranked AS (
  SELECT id, row_number() OVER (PARTITION BY user_id, md5(lower(btrim(content))) ORDER BY created_at, id) AS rn
  FROM memories WHERE status IN ('active', 'candidate')
)
UPDATE memories m SET status = 'rejected', updated_at = now() FROM ranked r WHERE m.id = r.id AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS memories_unique_live_content
  ON memories (user_id, md5(lower(btrim(content)))) WHERE status IN ('active', 'candidate');

-- extraction idempotency lookups ("was this message already mined for memories?")
CREATE INDEX IF NOT EXISTS memories_source_message_idx ON memories (source_message_id) WHERE source_message_id IS NOT NULL;
-- temporary-memory expiry sweep
CREATE INDEX IF NOT EXISTS memories_expiry_idx ON memories (expires_at) WHERE expires_at IS NOT NULL AND status IN ('active', 'candidate');

-- ---------------------------------------------------------------- conversation summaries: one per conversation/kind
DELETE FROM conversation_summaries a USING conversation_summaries b
 WHERE a.kind = b.kind AND a.conversation_id = b.conversation_id AND a.kind IN ('conversation', 'rolling')
   AND (a.created_at, a.id) < (b.created_at, b.id);
DELETE FROM conversation_summaries a USING conversation_summaries b
 WHERE a.kind = 'topic' AND b.kind = 'topic' AND a.conversation_id = b.conversation_id AND a.topic IS NOT DISTINCT FROM b.topic
   AND (a.created_at, a.id) < (b.created_at, b.id);

CREATE UNIQUE INDEX IF NOT EXISTS conversation_summaries_one_conversation_idx ON conversation_summaries (conversation_id) WHERE kind = 'conversation';
CREATE UNIQUE INDEX IF NOT EXISTS conversation_summaries_one_rolling_idx ON conversation_summaries (conversation_id) WHERE kind = 'rolling';
CREATE UNIQUE INDEX IF NOT EXISTS conversation_summaries_one_topic_idx ON conversation_summaries (conversation_id, topic) WHERE kind = 'topic';

-- ---------------------------------------------------------------- context sections: one row per (document, position)
DELETE FROM context_sections a USING context_sections b
 WHERE a.document_id = b.document_id AND a.position = b.position AND a.ctid < b.ctid;
CREATE UNIQUE INDEX IF NOT EXISTS context_sections_doc_position_uidx ON context_sections (document_id, position);

-- ---------------------------------------------------------------- orphaned embeddings (owner row no longer exists)
-- embeddings.owner_id is polymorphic (no FK), so deletes elsewhere can leave stale vectors behind.
DELETE FROM embeddings e WHERE e.owner_type = 'memory' AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = e.owner_id);
DELETE FROM embeddings e WHERE e.owner_type = 'conversation_summary' AND NOT EXISTS (SELECT 1 FROM conversation_summaries s WHERE s.id = e.owner_id);
DELETE FROM embeddings e WHERE e.owner_type = 'context_document' AND NOT EXISTS (SELECT 1 FROM context_sections c WHERE c.id = e.owner_id);
DELETE FROM embeddings e WHERE e.owner_type = 'message' AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = e.owner_id);
DELETE FROM embeddings e WHERE e.owner_type = 'goal' AND NOT EXISTS (SELECT 1 FROM goals g WHERE g.id = e.owner_id);
DELETE FROM embeddings e WHERE e.owner_type = 'knowledge_chunk' AND NOT EXISTS (SELECT 1 FROM knowledge_chunks k WHERE k.id = e.owner_id);

-- ---------------------------------------------------------------- retention pruning support
CREATE INDEX IF NOT EXISTS retrieval_logs_created_idx ON retrieval_logs (created_at);
CREATE INDEX IF NOT EXISTS tool_calls_created_idx ON tool_calls (created_at);
CREATE INDEX IF NOT EXISTS web_research_logs_created_idx ON web_research_logs (created_at);
CREATE INDEX IF NOT EXISTS embedding_cache_created_idx ON embedding_cache (created_at);
