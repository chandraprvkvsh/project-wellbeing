-- Section-level index of life-context documents (retrieval unit) + idempotent candidate commits.
CREATE TABLE context_sections (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES life_context_documents(id) ON DELETE CASCADE,
  slug        text NOT NULL,
  position    integer NOT NULL,
  heading     text,
  content     text NOT NULL,
  tsv         tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(heading, '') || ' ' || content)) STORED
);
CREATE INDEX context_sections_doc_idx ON context_sections (document_id, position);
CREATE INDEX context_sections_tsv_idx ON context_sections USING gin (tsv);

ALTER TABLE context_candidates ADD COLUMN committed_at timestamptz;
