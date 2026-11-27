-- Knowledge catalogue at scale: reading-list tiers, expected file names, drop-folder scan jobs.

ALTER TABLE knowledge_sources
  ADD COLUMN IF NOT EXISTS tier integer CHECK (tier BETWEEN 1 AND 3),   -- 1 core · 2 extended · 3 deep
  ADD COLUMN IF NOT EXISTS expected_filename text,                      -- e.g. sample-guide.epub (any supported extension is accepted)
  ADD COLUMN IF NOT EXISTS formats_ok text[],
  ADD COLUMN IF NOT EXISTS edition_note text,
  ADD COLUMN IF NOT EXISTS file_hash text,                              -- sha256 of the file last ingested (fast "unchanged" check)
  ADD COLUMN IF NOT EXISTS large boolean NOT NULL DEFAULT false;        -- big downloads: not kept in the raw cache after ingest

CREATE INDEX IF NOT EXISTS knowledge_sources_tier_idx ON knowledge_sources (tier, category);

-- One row per "scan the drop folder" run (CLI or UI); the UI polls it.
CREATE TABLE IF NOT EXISTS folder_scans (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
  options     jsonb NOT NULL DEFAULT '{}'::jsonb,
  progress    jsonb NOT NULL DEFAULT '{}'::jsonb,   -- { total, done, current, etaSeconds }
  report      jsonb,                                  -- final per-file outcomes
  error       text,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
