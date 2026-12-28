-- Live knowledge updates: source management, atomic re-ingest support, per-document search language,
-- contextual retrieval prefixes, prompt-injection flags and the folder-watcher state.

-- ---------------------------------------------------------------- source management
ALTER TABLE knowledge_sources
  ADD COLUMN IF NOT EXISTS enabled         boolean NOT NULL DEFAULT true,   -- false ⇒ excluded from retrieval/search, nothing is deleted
  ADD COLUMN IF NOT EXISTS deleted_at      timestamptz,                      -- soft delete (undo window); hard-deleted by the maintenance tick
  ADD COLUMN IF NOT EXISTS file_missing_at timestamptz,                      -- the watched file disappeared; the index is kept until you decide
  ADD COLUMN IF NOT EXISTS contextual      boolean NOT NULL DEFAULT false,   -- chunks carry an LLM-written situating prefix (contextual retrieval)
  ADD COLUMN IF NOT EXISTS duplicate_of    uuid REFERENCES knowledge_sources(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS norm_key        text,                             -- normalised "title|author surname" for edition de-duplication
  ADD COLUMN IF NOT EXISTS user_edited     boolean NOT NULL DEFAULT false,   -- you edited title/author/category/year/trust/notes: manifest syncs must not overwrite them
  ADD COLUMN IF NOT EXISTS file_sig        text;                             -- "size:mtimeMs" of the dropped file last indexed (lets the watcher skip unchanged files without hashing)

CREATE INDEX IF NOT EXISTS knowledge_sources_active_idx ON knowledge_sources (id) WHERE enabled AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS knowledge_sources_norm_key_idx ON knowledge_sources (norm_key) WHERE norm_key IS NOT NULL;

-- ---------------------------------------------------------------- documents / chunks
ALTER TABLE knowledge_documents
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;               -- bumped every time a changed file replaces the previous one

ALTER TABLE knowledge_chunks
  ADD COLUMN IF NOT EXISTS fts_config      regconfig NOT NULL DEFAULT 'english',   -- 'simple' for non-English documents so keyword search still works
  ADD COLUMN IF NOT EXISTS context_prefix  text,                                    -- contextual-retrieval prefix (indexed + embedded, never displayed as the passage)
  ADD COLUMN IF NOT EXISTS suspicious      boolean NOT NULL DEFAULT false;          -- looks like an instruction aimed at an AI: still stored, de-prioritised, fenced

-- The generated search vector now honours the per-chunk language and the contextual prefix (rewrites the table once).
ALTER TABLE knowledge_chunks ALTER COLUMN tsv SET EXPRESSION AS (
  setweight(to_tsvector(fts_config, coalesce(title, '') || ' ' || coalesce(chapter, '') || ' ' || coalesce(section, '')), 'B') ||
  setweight(to_tsvector(fts_config, coalesce(context_prefix, '')), 'C') ||
  setweight(to_tsvector(fts_config, content), 'A'));

CREATE INDEX IF NOT EXISTS knowledge_chunks_suspicious_idx ON knowledge_chunks (source_id) WHERE suspicious;

-- ---------------------------------------------------------------- folder watcher
-- One row of shared state (readable from any process / API route) + a short activity log.
CREATE TABLE IF NOT EXISTS kb_watch_state (
  id              integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  last_scan_at    timestamptz,
  last_change_at  timestamptz,
  scanning        boolean NOT NULL DEFAULT false,
  pending         integer NOT NULL DEFAULT 0,
  last_error      text,
  heartbeat_at    timestamptz,
  leader          text,
  paused          boolean NOT NULL DEFAULT false
);
INSERT INTO kb_watch_state (id) VALUES (1) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS kb_watch_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  kind       text NOT NULL CHECK (kind IN ('added', 'updated', 'removed', 'renamed', 'unchanged', 'failed', 'info', 'error')),
  path       text,
  source_id  uuid,
  message    text
);
CREATE INDEX IF NOT EXISTS kb_watch_events_at_idx ON kb_watch_events (at DESC);
