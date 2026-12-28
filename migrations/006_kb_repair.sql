-- One-time repair of knowledge sources left in a bad state by earlier bulk runs / folder scans.
--
-- Symptom: a reading-list book the user had not supplied (or whose dropped file was later removed) sat in `failed` ("File not found: …")
-- with a stale local_path/file_hash. A file dropped later under a different name or format then looked like "the same file that failed" and
-- was refused. The application now (a) keeps such entries `needs_upload`, (b) records which file HASH a failure applied to, and (c) repairs
-- stale entries on every manifest sync — this migration cleans up what already exists, including rows that cannot be checked from SQL.

UPDATE knowledge_sources s SET
  acquisition_status = 'needs_upload',
  ingestion_status   = 'not_ingested',
  local_path         = NULL,
  last_error         = NULL,
  file_hash          = NULL,
  file_sig           = NULL,
  file_missing_at    = NULL,
  updated_at         = now()
WHERE s.manifest_id IS NOT NULL
  AND s.source_url IS NULL                                    -- not downloadable: the user has to supply the file
  AND s.deleted_at IS NULL
  AND s.ingestion_status = 'failed'
  AND (s.last_error ~* 'file not found|requires you to upload|no file and no url')   -- the failure was "there is no file", not a problem with a file
  AND NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.source_id = s.id);

-- Their earlier failed jobs described a missing file, not a bad one: make sure none of them can ever read as "the same file failed".
UPDATE ingestion_jobs j SET stats = (COALESCE(j.stats, '{}'::jsonb) - 'fileHash')
WHERE j.status = 'failed' AND COALESCE(j.stats ->> 'errorCode', '') = 'acquisition' AND j.stats ? 'fileHash';
