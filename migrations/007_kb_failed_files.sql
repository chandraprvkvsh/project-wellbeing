-- Ledger of dropped files that failed for a reason that lives IN the file (corrupt, DRM, scanned, garbled …).
--
-- Keyed by (repo-relative path, content hash): "the same file" means the same path AND the same bytes. The folder scan consults it to avoid
-- re-reading a file that already failed, and a file with different bytes (a corrected copy) or a different path is always tried.
-- Deliberately independent of knowledge_sources.ingestion_status / local_path / the order of ingestion_jobs, which concurrent actors
-- (watcher, manual scan, queue drain, bulk runs) legitimately change. Transient problems (file not found, timeouts, embedding, disk) are never recorded.

CREATE TABLE IF NOT EXISTS kb_failed_files (
  path        text NOT NULL,
  hash        text NOT NULL,
  source_id   uuid REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  error_code  text NOT NULL,
  message     text NOT NULL,
  failed_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (path, hash)
);
CREATE INDEX IF NOT EXISTS kb_failed_files_source_idx ON kb_failed_files (source_id);
