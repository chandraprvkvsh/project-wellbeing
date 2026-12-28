-- Project Wellbeing — initial schema.
-- Embedding dimensionality is fixed at 1536 (the configured embeddings provider must return dimensions=1536
-- so that HNSW indexes — limited to 2000 dims — stay usable). Changing it requires a new migration + reindex.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------- users
-- Single-user local app. One fixed row is created; the table exists so data is user-scoped and exportable.
CREATE TABLE users (
  id           uuid PRIMARY KEY,
  display_name text NOT NULL DEFAULT 'Me',
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
INSERT INTO users (id, display_name) VALUES ('00000000-0000-0000-0000-000000000001', 'Me');

-- ---------------------------------------------------------------- conversations
CREATE TABLE conversations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFAULT '00000000-0000-0000-0000-000000000001',
  title       text NOT NULL DEFAULT 'New conversation',
  title_locked boolean NOT NULL DEFAULT false,      -- true once the user renamed manually (no auto-title)
  summary     text,
  topics      text[] NOT NULL DEFAULT '{}',
  starred     boolean NOT NULL DEFAULT false,
  archived    boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  tsv         tsvector GENERATED ALWAYS AS (
                setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
                setweight(to_tsvector('english', coalesce(summary, '')), 'B')) STORED
);
CREATE INDEX conversations_user_updated_idx ON conversations (user_id, archived, updated_at DESC);
CREATE INDEX conversations_tsv_idx ON conversations USING gin (tsv);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq             bigint GENERATED ALWAYS AS IDENTITY,
  role            text NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content         text NOT NULL DEFAULT '',
  status          text NOT NULL DEFAULT 'complete' CHECK (status IN ('streaming', 'complete', 'error', 'cancelled')),
  important       boolean NOT NULL DEFAULT false,   -- flagged by important-message extraction
  -- assistant messages: { evidence: EvidenceItem[], whyThisAnswer, toolActivity, webSources, usage, model, debug?, error? }
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  tsv             tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED
);
CREATE INDEX messages_conv_seq_idx ON messages (conversation_id, seq);
CREATE INDEX messages_tsv_idx ON messages USING gin (tsv);
CREATE INDEX messages_important_idx ON messages (conversation_id) WHERE important;

CREATE TABLE conversation_summaries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('rolling', 'topic', 'conversation')),
  topic           text,
  content         text NOT NULL,
  topics          text[] NOT NULL DEFAULT '{}',
  from_seq        bigint,
  to_seq          bigint,
  created_at      timestamptz NOT NULL DEFAULT now(),
  tsv             tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(topic, '') || ' ' || content)) STORED
);
CREATE INDEX conversation_summaries_conv_idx ON conversation_summaries (conversation_id, kind, created_at DESC);
CREATE INDEX conversation_summaries_tsv_idx ON conversation_summaries USING gin (tsv);

-- ---------------------------------------------------------------- memories
CREATE TABLE memories (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFAULT '00000000-0000-0000-0000-000000000001',
  type                   text NOT NULL CHECK (type IN ('episodic', 'semantic')),
  kind                   text NOT NULL DEFAULT 'FACT' CHECK (kind IN ('FACT','PREFERENCE','GOAL','BELIEF','INFERENCE','HYPOTHESIS','TEMPORARY_STATE')),
  domain                 text,                       -- ContextDomain, nullable
  content                text NOT NULL,
  source_conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  source_message_id      uuid REFERENCES messages(id) ON DELETE SET NULL,
  source                 text NOT NULL DEFAULT 'conversation',   -- conversation | interview | manual | extraction
  confidence             real NOT NULL DEFAULT 0.7 CHECK (confidence BETWEEN 0 AND 1),
  importance             real NOT NULL DEFAULT 0.5 CHECK (importance BETWEEN 0 AND 1),
  permanence             text NOT NULL DEFAULT 'long_term' CHECK (permanence IN ('long_term', 'medium_term', 'temporary')),
  expires_at             timestamptz,
  status                 text NOT NULL DEFAULT 'active' CHECK (status IN ('candidate', 'active', 'disabled', 'superseded', 'rejected')),
  user_confirmed         boolean NOT NULL DEFAULT false,
  superseded_by          uuid REFERENCES memories(id) ON DELETE SET NULL,
  occurred_at            timestamptz,                -- for episodic memories: when the event happened
  last_observed_at       timestamptz NOT NULL DEFAULT now(),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  tsv                    tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED
);
CREATE INDEX memories_status_idx ON memories (user_id, status, type);
CREATE INDEX memories_tsv_idx ON memories USING gin (tsv);
CREATE INDEX memories_source_conv_idx ON memories (source_conversation_id);

CREATE TABLE memory_events (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  memory_id  uuid REFERENCES memories(id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN ('created', 'edited', 'confirmed', 'rejected', 'disabled', 'enabled', 'superseded', 'deleted', 'auto_saved', 'expired')),
  before     jsonb,
  after      jsonb,
  reason     text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX memory_events_memory_idx ON memory_events (memory_id, created_at DESC);

-- ---------------------------------------------------------------- life context
CREATE TABLE life_context_documents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFAULT '00000000-0000-0000-0000-000000000001',
  domain             text NOT NULL,                  -- slug, equals the Markdown file name without .md
  title              text NOT NULL,
  content            text NOT NULL DEFAULT '',
  current_version    integer NOT NULL DEFAULT 0,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_at         timestamptz NOT NULL DEFAULT now(),
  tsv                tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(title, '') || ' ' || content)) STORED,
  UNIQUE (user_id, domain)
);
CREATE INDEX life_context_documents_tsv_idx ON life_context_documents USING gin (tsv);

CREATE TABLE life_context_versions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id    uuid NOT NULL REFERENCES life_context_documents(id) ON DELETE CASCADE,
  version        integer NOT NULL,
  content        text NOT NULL,
  change_summary text,
  source         text NOT NULL CHECK (source IN ('manual', 'extraction', 'regenerate', 'restore', 'import', 'seed')),
  evidence       jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{statement, confidence, permanence, kind, source, sourceRef}]
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version)
);

-- Extracted-but-not-yet-approved context statements (the review screen in "Build My Life Context").
CREATE TABLE context_candidates (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFAULT '00000000-0000-0000-0000-000000000001',
  batch_id        uuid NOT NULL,                      -- one interview submission == one batch
  category        text NOT NULL,                      -- domain slug
  statement       text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('FACT','PREFERENCE','GOAL','BELIEF','INFERENCE','HYPOTHESIS','TEMPORARY_STATE')),
  confidence      real NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  permanence      text NOT NULL CHECK (permanence IN ('long_term', 'medium_term', 'temporary')),
  source          text NOT NULL DEFAULT 'interview',
  source_excerpt  text,
  uncertainty     text,                               -- contradictions / uncertainty notes
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  user_confirmed  boolean NOT NULL DEFAULT false,
  last_observed   timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX context_candidates_batch_idx ON context_candidates (batch_id, status);

-- ---------------------------------------------------------------- knowledge base
CREATE TABLE knowledge_sources (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  manifest_id        text UNIQUE,                    -- id from knowledge/manifest.yaml (null for uploads)
  title              text NOT NULL,
  author             text,
  category           text NOT NULL DEFAULT 'general',
  source_type        text NOT NULL DEFAULT 'book' CHECK (source_type IN ('book', 'paper', 'essay', 'article', 'report', 'web', 'note', 'personal_document', 'other')),
  visibility         text NOT NULL DEFAULT 'PUBLIC' CHECK (visibility IN ('PUBLIC', 'USER_PRIVATE')),
  source_url         text,
  license            text,
  provenance         text,
  publication_year   integer,
  domain             text,
  authority          real NOT NULL DEFAULT 0.5 CHECK (authority BETWEEN 0 AND 1),
  reliability_notes  text,
  acquisition_status text NOT NULL DEFAULT 'pending' CHECK (acquisition_status IN ('pending', 'downloaded', 'available', 'needs_upload', 'failed')),
  ingestion_status   text NOT NULL DEFAULT 'not_ingested' CHECK (ingestion_status IN ('not_ingested', 'queued', 'ingesting', 'ingested', 'partial', 'failed')),
  local_path         text,
  priority           integer NOT NULL DEFAULT 3,
  notes              text,
  description        text,
  last_error         text,
  last_indexed_at    timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX knowledge_sources_visibility_idx ON knowledge_sources (visibility, category);

CREATE TABLE knowledge_documents (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id        uuid NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  title            text NOT NULL,
  author           text,
  doc_type         text,
  publication_year integer,
  content_hash     text NOT NULL,                     -- sha256 of the raw file → idempotent ingestion
  raw_path         text,
  mime_type        text,
  char_count       integer,
  status           text NOT NULL DEFAULT 'parsed' CHECK (status IN ('parsed', 'chunked', 'embedded', 'partial', 'failed')),
  error            text,
  structure        jsonb NOT NULL DEFAULT '[]'::jsonb,   -- outline: [{level, title}]
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, content_hash)
);

CREATE TABLE knowledge_chunks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id      uuid NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
  source_id        uuid NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  chunk_index      integer NOT NULL,
  content          text NOT NULL,
  content_hash     text NOT NULL,
  title            text,
  author           text,
  chapter          text,
  section          text,
  publication_year integer,
  doc_type         text,
  visibility       text NOT NULL DEFAULT 'PUBLIC' CHECK (visibility IN ('PUBLIC', 'USER_PRIVATE')),
  token_count      integer NOT NULL DEFAULT 0,
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  tsv              tsvector GENERATED ALWAYS AS (
                     setweight(to_tsvector('english', coalesce(title, '') || ' ' || coalesce(chapter, '') || ' ' || coalesce(section, '')), 'B') ||
                     setweight(to_tsvector('english', content), 'A')) STORED,
  UNIQUE (document_id, chunk_index)
);
CREATE INDEX knowledge_chunks_tsv_idx ON knowledge_chunks USING gin (tsv);
CREATE INDEX knowledge_chunks_source_idx ON knowledge_chunks (source_id);
CREATE INDEX knowledge_chunks_visibility_idx ON knowledge_chunks (visibility);

-- ---------------------------------------------------------------- embeddings
-- Generic vector store. owner_type distinguishes PERSONAL corpora from PUBLIC knowledge; retrieval code must
-- always filter by owner_type so that "a book says" is never confused with "the user said".
CREATE TABLE embeddings (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_type   text NOT NULL CHECK (owner_type IN ('knowledge_chunk', 'memory', 'context_document', 'conversation_summary', 'message', 'goal', 'note')),
  owner_id     uuid NOT NULL,
  content_hash text NOT NULL,
  model        text NOT NULL,
  embedding    vector(1536) NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_type, owner_id)
);
CREATE INDEX embeddings_owner_idx ON embeddings (owner_type, owner_id);
CREATE INDEX embeddings_hnsw_idx ON embeddings USING hnsw (embedding vector_cosine_ops);

-- Cost control: identical text is never embedded twice (per model).
CREATE TABLE embedding_cache (
  content_hash text NOT NULL,
  model        text NOT NULL,
  embedding    vector(1536) NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (content_hash, model)
);

-- ---------------------------------------------------------------- goals / preferences / feedback
CREATE TABLE goals (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFAULT '00000000-0000-0000-0000-000000000001',
  title       text NOT NULL,
  description text,
  domain      text,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'achieved', 'abandoned')),
  target_date date,
  progress    real NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 1),
  source      text NOT NULL DEFAULT 'manual',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Key/value store for app settings ("settings.*"), advice preferences ("advice.*") and prompt overrides ("prompt.*").
CREATE TABLE preferences (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFAULT '00000000-0000-0000-0000-000000000001',
  key        text NOT NULL,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

CREATE TABLE feedback (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  rating     text NOT NULL CHECK (rating IN ('up', 'down')),
  comment    text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id)
);

-- ---------------------------------------------------------------- observability / logs
CREATE TABLE retrieval_logs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid REFERENCES conversations(id) ON DELETE CASCADE,
  message_id      uuid REFERENCES messages(id) ON DELETE CASCADE,
  request_id      text,
  query           text NOT NULL,
  analysis        jsonb NOT NULL DEFAULT '{}'::jsonb,   -- intent, domains, subqueries, needsWeb...
  candidates      jsonb NOT NULL DEFAULT '[]'::jsonb,   -- every candidate with vector/lexical/rerank scores
  selected        jsonb NOT NULL DEFAULT '[]'::jsonb,
  composition     jsonb NOT NULL DEFAULT '{}'::jsonb,   -- final context composition
  latency_ms      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX retrieval_logs_message_idx ON retrieval_logs (message_id);

CREATE TABLE web_research_logs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid REFERENCES conversations(id) ON DELETE CASCADE,
  message_id      uuid REFERENCES messages(id) ON DELETE CASCADE,
  query           text NOT NULL,
  sources         jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{url,title,domain,snippet?}]
  status          text NOT NULL DEFAULT 'ok',
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX web_research_logs_message_idx ON web_research_logs (message_id);

CREATE TABLE tool_calls (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid REFERENCES conversations(id) ON DELETE CASCADE,
  message_id      uuid REFERENCES messages(id) ON DELETE CASCADE,
  tool_name       text NOT NULL,
  arguments       jsonb NOT NULL DEFAULT '{}'::jsonb,
  result_summary  text,
  status          text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'invalid_arguments')),
  error           text,
  latency_ms      integer,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tool_calls_message_idx ON tool_calls (message_id);

CREATE TABLE ingestion_jobs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id     uuid REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  kind          text NOT NULL DEFAULT 'ingest' CHECK (kind IN ('ingest', 'reindex', 'embed_retry', 'rebuild')),
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'retry')),
  stage         text,                                   -- download | validate | parse | clean | structure | chunk | embed | index | quality
  progress      real NOT NULL DEFAULT 0,
  attempts      integer NOT NULL DEFAULT 0,
  next_retry_at timestamptz,
  error         text,
  stats         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ingestion_jobs_status_idx ON ingestion_jobs (status, next_retry_at);
