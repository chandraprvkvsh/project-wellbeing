import fs from "node:fs";
import { dataPaths, env } from "@/server/config";
import { query, queryOne, queryRows, tx } from "@/server/db";
import { aiEnvConfig, embedAndStore } from "@/server/ai";
import { AppError } from "@/server/errors";
import path from "node:path";
import { safeFileName, safeJoin, validateUpload } from "@/server/files/safe";
import { logger } from "@/server/log";
import type { KnowledgeChunkResponse } from "@/shared/api";
import type { KnowledgeSearchHit, KnowledgeSourceDTO, Visibility } from "@/shared/types";
import { enqueueIngest, markEditionDuplicates, requestDiskGuard, resolveLocalPath } from "@/server/rag/ingest";
import { repairMissingFiles } from "@/server/rag/manifest";
import { errorCodeOf } from "@/server/rag/errors";
import { embeddingText } from "@/server/rag/types";
import { sha256 } from "@/server/util/hash";

interface SourceRow {
  id: string; manifest_id: string | null; title: string; author: string | null; category: string; source_type: string; visibility: Visibility;
  source_url: string | null; license: string | null; provenance: string | null; publication_year: number | null; authority: number;
  reliability_notes: string | null; acquisition_status: KnowledgeSourceDTO["acquisitionStatus"]; ingestion_status: KnowledgeSourceDTO["ingestionStatus"];
  priority: number; notes: string | null; description: string | null; last_error: string | null; last_indexed_at: Date | null;
  tier: number | null; expected_filename: string | null; local_path: string | null; edition_note: string | null;
  enabled: boolean; deleted_at: Date | null; file_missing_at: Date | null; contextual: boolean; duplicate_of: string | null; duplicate_title: string | null;
  doc_count: string; chunk_count: string; embedded_count: string; token_count: string; suspicious_count: string; current_model_count: string; version: number | null;
  job_progress: number | null; job_stage: string | null; job_status: string | null;
}

/** Embedding model names are config, but they are inlined into SQL below — only ever accept a conservative character set. */
function currentModelLiteral(): string {
  const m = aiEnvConfig().embeddingModel;
  return `'${/^[\w.\-:/]+$/.test(m) ? m : "unknown"}'`;
}

function sourceSelect(): string {
  return `
  SELECT s.*, dup.title AS duplicate_title,
    (SELECT count(*) FROM knowledge_documents d WHERE d.source_id = s.id) AS doc_count,
    (SELECT max(d.version) FROM knowledge_documents d WHERE d.source_id = s.id) AS version,
    job.progress AS job_progress, job.stage AS job_stage, job.status AS job_status,
    agg.chunk_count, agg.token_count, agg.suspicious_count, agg.embedded_count, agg.current_model_count
  FROM knowledge_sources s
  LEFT JOIN knowledge_sources dup ON dup.id = s.duplicate_of
  LEFT JOIN LATERAL (SELECT j.progress, j.stage, j.status FROM ingestion_jobs j WHERE j.source_id = s.id AND j.status IN ('queued', 'running', 'retry') ORDER BY j.created_at DESC LIMIT 1) job ON true
  LEFT JOIN LATERAL (
    SELECT count(c.id) AS chunk_count, COALESCE(sum(c.token_count), 0) AS token_count, count(c.id) FILTER (WHERE c.suspicious) AS suspicious_count,
           count(e.id) AS embedded_count, count(e.id) FILTER (WHERE e.model = ${currentModelLiteral()}) AS current_model_count
    FROM knowledge_chunks c LEFT JOIN embeddings e ON e.owner_type = 'knowledge_chunk' AND e.owner_id = c.id WHERE c.source_id = s.id
  ) agg ON true`;
}

// No price estimate is available until the operator configures their provider price.

/** One plain-language explanation + fix for a failed/partial source. */
export function errorHint(code: string | null | undefined, error: string | null | undefined): string | null {
  if (!error) return null;
  const c = code ?? errorCodeOf(new Error(error));
  const map: Record<string, string> = {
    drm: "This file is copy-protected. Use a DRM-free copy you are entitled to (e.g. exported EPUB/PDF) and replace the file.",
    scanned_pdf: "This PDF is a scan (pictures of pages). Run OCR on it first (e.g. ocrmypdf) and replace the file.",
    too_large: "The file is bigger than the limit. Split it into volumes, or raise MAX_INGEST_FILE_MB.",
    corrupt: "The file looks damaged or is not what its extension says. Re-download it and replace the file.",
    unsupported_format: "This format is not supported. Convert it to EPUB, PDF, DOCX, HTML, Markdown or TXT.",
    garbled_text: "The text could not be read properly (unusual font encoding). Try another edition or an EPUB.",
    empty: "No readable text was found in the file.",
    acquisition: "The file could not be fetched. Check the file/URL, or upload your own copy.",
    embedding: "Embedding is temporarily unavailable. It retries automatically; press Retry to try now.",
    timeout: "This file took too long to process. Retry, or raise INGEST_TIMEOUT_MIN.",
    disk_full: "The disk is almost full. Free some space (Postgres shares it) and press Retry.",
  };
  return map[c] ?? "Press Retry. If it keeps failing, the details above explain why.";
}

function toDTO(r: SourceRow): KnowledgeSourceDTO {
  const chunks = Number(r.chunk_count);
  const tokens = Number(r.token_count);
  const staleChunks = Math.max(0, chunks - Number(r.current_model_count));
  const status = r.ingestion_status;
  return {
    id: r.id, manifestId: r.manifest_id, title: r.title, author: r.author, category: r.category, sourceType: r.source_type, visibility: r.visibility,
    sourceUrl: r.source_url, license: r.license, provenance: r.provenance, publicationYear: r.publication_year, authority: Number(r.authority),
    reliabilityNotes: r.reliability_notes, acquisitionStatus: r.acquisition_status, ingestionStatus: status, priority: r.priority,
    notes: r.notes, description: r.description, lastError: r.last_error, lastIndexedAt: r.last_indexed_at ? new Date(r.last_indexed_at).toISOString() : null,
    documentCount: Number(r.doc_count), chunkCount: chunks, embeddedChunkCount: Number(r.embedded_count),
    tier: r.tier, expectedFilename: r.expected_filename, localPath: r.local_path?.startsWith("data:") ? null : r.local_path, editionNote: r.edition_note,
    enabled: r.enabled, deletedAt: r.deleted_at ? new Date(r.deleted_at).toISOString() : null, fileMissing: !!r.file_missing_at, contextual: r.contextual,
    version: r.version ?? undefined, tokenCount: tokens, embedCostUsd: env().EMBEDDING_PRICE_PER_M === undefined ? undefined : Math.round((tokens / 1e6) * env().EMBEDDING_PRICE_PER_M! * 1000) / 1000,
    suspiciousChunks: Number(r.suspicious_count), staleEmbeddings: chunks ? staleChunks : 0,
    duplicateOf: r.duplicate_of ? { id: r.duplicate_of, title: r.duplicate_title ?? "another copy" } : null,
    hint: status === "failed" || status === "partial" ? errorHint(null, r.last_error) : null,
    indexing: r.job_status ? { progress: Number(r.job_progress ?? 0), stage: r.job_stage, status: r.job_status } : null,
  };
}

export interface ListFilters {
  category?: string;
  visibility?: Visibility;
  q?: string;
  tier?: number;
  /** ready | indexing | failed | partial | not_indexed | disabled | missing | stale */
  status?: string;
  includeDeleted?: boolean;
}

export async function listKnowledgeSources(filters: ListFilters = {}): Promise<{ sources: KnowledgeSourceDTO[]; totals: { sources: number; documents: number; chunks: number; embeddedChunks: number; disabledSources: number } }> {
  const where: string[] = [filters.includeDeleted ? "TRUE" : "s.deleted_at IS NULL"];
  const params: unknown[] = [];
  if (filters.category) (params.push(filters.category), where.push(`s.category = $${params.length}`));
  if (filters.visibility) (params.push(filters.visibility), where.push(`s.visibility = $${params.length}`));
  if (filters.tier) (params.push(filters.tier), where.push(`s.tier = $${params.length}`));
  if (filters.q?.trim()) (params.push(`%${filters.q.trim().replace(/[%_\\]/g, "\\$&")}%`), where.push(`(s.title ILIKE $${params.length} OR s.author ILIKE $${params.length})`));
  const st: Record<string, string> = {
    ready: "s.ingestion_status = 'ingested'", indexing: "s.ingestion_status IN ('queued','ingesting')", failed: "s.ingestion_status = 'failed'", partial: "s.ingestion_status = 'partial'",
    not_indexed: "s.ingestion_status = 'not_ingested'", disabled: "NOT s.enabled", missing: "s.file_missing_at IS NOT NULL",
  };
  if (filters.status && st[filters.status]) where.push(st[filters.status]);
  const rows = await queryRows<SourceRow>(`${sourceSelect()} WHERE ${where.join(" AND ")} ORDER BY COALESCE(s.tier, 3), s.priority, s.category, s.title`, params);
  let sources = rows.map(toDTO);
  if (filters.status === "stale") sources = sources.filter((x) => (x.staleEmbeddings ?? 0) > 0);
  const live = sources.filter((x) => x.enabled !== false);
  return {
    sources,
    totals: {
      sources: live.length,
      documents: live.reduce((n, x) => n + x.documentCount, 0),
      chunks: live.reduce((n, x) => n + x.chunkCount, 0),
      embeddedChunks: live.reduce((n, x) => n + x.embeddedChunkCount, 0),
      disabledSources: sources.filter((x) => x.enabled === false).length,
    },
  };
}

export async function getKnowledgeSource(id: string) {
  const row = await queryOne<SourceRow>(`${sourceSelect()} WHERE s.id = $1`, [id]);
  if (!row) throw new AppError("not_found", "Knowledge source not found.");
  const docs = await queryRows<{ id: string; title: string; status: string; chunk_count: string; char_count: number | null; error: string | null; created_at: Date; structure: Array<{ level: number; title: string }>; version: number }>(
    `SELECT d.id, d.title, d.status, d.version, (SELECT count(*) FROM knowledge_chunks c WHERE c.document_id = d.id) AS chunk_count, d.char_count, d.error, d.created_at, d.structure
     FROM knowledge_documents d WHERE d.source_id = $1 ORDER BY d.created_at DESC`,
    [id],
  );
  const jobs = await queryRows<{ id: string; kind: string; status: string; stage: string | null; progress: number; attempts: number; error: string | null; updated_at: Date; stats: Record<string, unknown> | null }>(
    "SELECT id, kind, status, stage, progress, attempts, error, updated_at, stats FROM ingestion_jobs WHERE source_id = $1 ORDER BY created_at DESC LIMIT 10",
    [id],
  );
  const dto = toDTO(row);
  const code = (jobs.find((j) => j.status === "failed")?.stats as { errorCode?: string } | null)?.errorCode;
  if (dto.ingestionStatus === "failed" || dto.ingestionStatus === "partial") dto.hint = errorHint(code, row.last_error);
  return {
    source: dto,
    documents: docs.map((d) => ({ id: d.id, title: d.title, status: d.status, chunkCount: Number(d.chunk_count), charCount: d.char_count, error: d.error, createdAt: new Date(d.created_at).toISOString(), version: d.version })),
    jobs: jobs.map((j) => ({ id: j.id, kind: j.kind, status: j.status, stage: j.stage, progress: Number(j.progress), attempts: j.attempts, error: j.error, updatedAt: new Date(j.updated_at).toISOString(), stats: j.stats ?? undefined })),
    outline: (docs[0]?.structure ?? []).slice(0, 300),
  };
}

async function removeContent(c: { query: typeof query }, sourceId: string): Promise<void> {
  await c.query("DELETE FROM embeddings WHERE owner_type = 'knowledge_chunk' AND owner_id IN (SELECT id FROM knowledge_chunks WHERE source_id = $1)", [sourceId]);
  await c.query("DELETE FROM knowledge_documents WHERE source_id = $1", [sourceId]); // chunks cascade
}

/**
 * Removes a source. Uploads are deleted entirely (row, chunks, vectors, stored file). Manifest-backed sources keep their
 * catalogue row (otherwise the next manifest sync would resurrect it): only their indexed content is cleared.
 */
export async function deleteKnowledgeSource(id: string): Promise<void> {
  const src = await queryOne<{ manifest_id: string | null; local_path: string | null }>("SELECT manifest_id, local_path FROM knowledge_sources WHERE id = $1", [id]);
  if (!src) throw new AppError("not_found", "Knowledge source not found.");
  await tx(async (c) => {
    await removeContent(c, id);
    if (src.manifest_id) await c.query("UPDATE knowledge_sources SET ingestion_status = 'not_ingested', last_indexed_at = NULL, last_error = NULL, deleted_at = NULL, enabled = true, file_missing_at = NULL, duplicate_of = NULL, contextual = false, file_hash = NULL, file_sig = NULL, updated_at = now() WHERE id = $1", [id]);
    else await c.query("DELETE FROM knowledge_sources WHERE id = $1", [id]);
  });
  if (!src.manifest_id && src.local_path?.startsWith("data:uploads/")) {
    const other = await queryOne("SELECT 1 FROM knowledge_sources WHERE local_path = $1", [src.local_path]);
    if (!other) {
      try {
        fs.rmSync(safeJoin(dataPaths().root, src.local_path.slice(5)), { force: true });
      } catch (e) {
        logger().warn({ err: (e as Error).message }, "could not remove uploaded file");
      }
    }
  }
}

export async function reindexSource(id: string): Promise<string> {
  const exists = await queryOne("SELECT 1 FROM knowledge_sources WHERE id = $1", [id]);
  if (!exists) throw new AppError("not_found", "Knowledge source not found.");
  return enqueueIngest(id, "reindex");
}

export async function getChunkPassage(chunkId: string): Promise<KnowledgeChunkResponse | null> {
  if (!/^[0-9a-f-]{36}$/i.test(chunkId)) return null;
  const c = await queryOne<{ id: string; source_id: string; document_id: string; chunk_index: number; title: string; author: string | null; chapter: string | null; section: string | null; content: string; visibility: Visibility; license: string | null; source_url: string | null }>(
    `SELECT c.id, c.source_id, c.document_id, c.chunk_index, s.title, c.author, c.chapter, c.section, c.content, c.visibility, s.license, s.source_url
     FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id WHERE c.id = $1 AND s.deleted_at IS NULL`,
    [chunkId],
  );
  if (!c) return null;
  const nb = await queryRows<{ chunk_index: number; content: string }>("SELECT chunk_index, content FROM knowledge_chunks WHERE document_id = $1 AND chunk_index IN ($2, $3)", [c.document_id, c.chunk_index - 1, c.chunk_index + 1]);
  const tail = (s: string) => (s.length > 700 ? "…" + s.slice(-700) : s);
  const head = (s: string) => (s.length > 700 ? s.slice(0, 700) + "…" : s);
  const before = nb.find((n) => n.chunk_index === c.chunk_index - 1);
  const after = nb.find((n) => n.chunk_index === c.chunk_index + 1);
  return { chunkId: c.id, sourceId: c.source_id, title: c.title, author: c.author, chapter: c.chapter, section: c.section, content: c.content, before: before ? tail(before.content) : null, after: after ? head(after.content) : null, license: c.license, sourceUrl: c.source_url, visibility: c.visibility };
}

/** Raw KnowledgeSearchHit list for the Knowledge page / GET /api/knowledge/search (uses the full retrieval pipeline). */
export function toSearchHit(e: { id: string; source: { sourceId?: string; documentId?: string; title: string; author?: string | null; chapter?: string | null; section?: string | null; visibility?: Visibility }; content: string; scores?: { vector?: number; lexical?: number; rerank?: number; final?: number } }): KnowledgeSearchHit {
  return {
    chunkId: e.id, sourceId: e.source.sourceId ?? "", documentId: e.source.documentId ?? "", title: e.source.title, author: e.source.author ?? null,
    chapter: e.source.chapter ?? null, section: e.source.section ?? null, visibility: e.source.visibility ?? "PUBLIC", content: e.content,
    vectorScore: e.scores?.vector ?? null, lexicalScore: e.scores?.lexical ?? null, rerankScore: e.scores?.rerank ?? null, score: e.scores?.final ?? 0,
  };
}

// ------------------------------------------------------------------ maintenance
export async function knowledgeStats() {
  // "searchable corpus": disabled and soft-deleted sources are not counted.
  const totals = await queryOne<{ sources: string; ingested: string; documents: string; chunks: string; embedded: string; private_chunks: string }>(
    `SELECT (SELECT count(*) FROM knowledge_sources) AS sources,
            (SELECT count(*) FROM knowledge_sources WHERE ingestion_status = 'ingested' AND enabled AND deleted_at IS NULL) AS ingested,
            (SELECT count(*) FROM knowledge_documents d JOIN knowledge_sources s ON s.id = d.source_id WHERE s.enabled AND s.deleted_at IS NULL) AS documents,
            (SELECT count(*) FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id WHERE s.enabled AND s.deleted_at IS NULL) AS chunks,
            (SELECT count(*) FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id JOIN embeddings e ON e.owner_type = 'knowledge_chunk' AND e.owner_id = c.id WHERE s.enabled AND s.deleted_at IS NULL) AS embedded,
            (SELECT count(*) FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id WHERE c.visibility = 'USER_PRIVATE' AND s.enabled AND s.deleted_at IS NULL) AS private_chunks`,
  );
  const byStatus = await queryRows<{ acquisition_status: string; ingestion_status: string; n: string }>("SELECT acquisition_status, ingestion_status, count(*) AS n FROM knowledge_sources GROUP BY 1, 2 ORDER BY 1, 2");
  const byCategory = await queryRows<{ category: string; sources: string; chunks: string }>(
    "SELECT s.category, count(DISTINCT s.id) AS sources, count(c.id) AS chunks FROM knowledge_sources s LEFT JOIN knowledge_chunks c ON c.source_id = s.id GROUP BY s.category ORDER BY s.category",
  );
  const jobs = await queryRows<{ status: string; n: string }>("SELECT status, count(*) AS n FROM ingestion_jobs GROUP BY status");
  const t = totals!;
  const chunks = Number(t.chunks);
  return {
    sources: Number(t.sources), ingestedSources: Number(t.ingested), documents: Number(t.documents), chunks, embeddedChunks: Number(t.embedded),
    embeddedPercent: chunks ? Math.round((Number(t.embedded) / chunks) * 1000) / 10 : 100, privateChunks: Number(t.private_chunks),
    byStatus: byStatus.map((r) => ({ acquisition: r.acquisition_status, ingestion: r.ingestion_status, count: Number(r.n) })),
    byCategory: byCategory.map((r) => ({ category: r.category, sources: Number(r.sources), chunks: Number(r.chunks) })),
    jobs: Object.fromEntries(jobs.map((j) => [j.status, Number(j.n)])),
  };
}

export interface IndexProblem {
  code: string;
  count: number;
  detail: string;
}

/** Consistency checks over the knowledge index. `ok` is false when any problem is found. */
export async function validateIndex(): Promise<{ ok: boolean; problems: IndexProblem[]; checked: { sources: number; documents: number; chunks: number } }> {
  const n = async (sql: string) => Number((await queryOne<{ n: string }>(sql))!.n);
  const checks: Array<[string, string, string]> = [
    ["orphan_embeddings", "Embeddings whose chunk no longer exists", "SELECT count(*) AS n FROM embeddings e WHERE e.owner_type = 'knowledge_chunk' AND NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.id = e.owner_id)"],
    ["chunks_without_embedding", "Chunks without a vector (retry with `npm run ingest`)", "SELECT count(*) AS n FROM knowledge_chunks c WHERE NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.owner_type = 'knowledge_chunk' AND e.owner_id = c.id)"],
    ["empty_documents", "Documents with zero chunks", "SELECT count(*) AS n FROM knowledge_documents d WHERE NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.document_id = d.id)"],
    ["empty_chunks", "Chunks with blank content", "SELECT count(*) AS n FROM knowledge_chunks WHERE length(btrim(content)) < 20"],
    ["duplicate_chunks", "Duplicate chunk text inside one document", "SELECT count(*) AS n FROM (SELECT document_id, content_hash FROM knowledge_chunks GROUP BY 1, 2 HAVING count(*) > 1) t"],
    ["ingested_without_chunks", "Sources marked ingested but holding no chunks", "SELECT count(*) AS n FROM knowledge_sources s WHERE s.ingestion_status = 'ingested' AND NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.source_id = s.id)"],
    ["chunk_visibility_mismatch", "Chunks whose visibility differs from their source", "SELECT count(*) AS n FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id WHERE c.visibility <> s.visibility"],
    ["missing_license", "Ingested PUBLIC sources without license/provenance metadata", "SELECT count(*) AS n FROM knowledge_sources WHERE visibility = 'PUBLIC' AND ingestion_status = 'ingested' AND (license IS NULL OR license = '')"],
  ];
  const problems: IndexProblem[] = [];
  for (const [code, detail, sql] of checks) {
    const count = await n(sql);
    if (count > 0) problems.push({ code, count, detail });
  }
  return { ok: problems.length === 0, problems, checked: { sources: await n("SELECT count(*) AS n FROM knowledge_sources"), documents: await n("SELECT count(*) AS n FROM knowledge_documents"), chunks: await n("SELECT count(*) AS n FROM knowledge_chunks") } };
}

/** Drops every knowledge vector (chunks stay). */
export async function clearKnowledgeVectors(): Promise<number> {
  const r = await query("DELETE FROM embeddings WHERE owner_type = 'knowledge_chunk'");
  return r.rowCount ?? 0;
}

/** Re-embeds all knowledge chunks (used after changing the embedding model). Returns number embedded. */
export async function rebuildKnowledgeEmbeddings(): Promise<number> {
  await clearKnowledgeVectors();
  let total = 0;
  for (;;) {
    const rows = await queryRows<{ id: string; content: string; title: string; author: string | null; chapter: string | null; section: string | null; publication_year: number | null; doc_type: string | null }>(
      `SELECT c.id, c.content, c.title, c.author, c.chapter, c.section, c.publication_year, c.doc_type FROM knowledge_chunks c
       WHERE NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.owner_type = 'knowledge_chunk' AND e.owner_id = c.id) ORDER BY c.id LIMIT 96`,
    );
    if (!rows.length) break;
    total += await embedAndStore(rows.map((r) => ({ ownerType: "knowledge_chunk" as const, ownerId: r.id, text: embeddingText({ title: r.title, author: r.author, chapter: r.chapter, section: r.section, publicationYear: r.publication_year, docType: r.doc_type, content: r.content }) })));
  }
  await query("UPDATE knowledge_documents SET status = 'embedded', error = NULL WHERE status = 'partial'");
  return total;
}

/** Clears all indexed knowledge (chunks, documents, vectors) and queues a forced re-ingest of every available source. */
export async function rebuildAll(): Promise<{ queued: number }> {
  await tx(async (c) => {
    await c.query("DELETE FROM embeddings WHERE owner_type = 'knowledge_chunk'");
    await c.query("DELETE FROM knowledge_documents");
    await c.query("UPDATE knowledge_sources SET ingestion_status = 'not_ingested', last_indexed_at = NULL, last_error = NULL");
  });
  return ingestAll({ force: true });
}

/** Queues ingestion for every source that has (or can download) content. `seedOnly` restricts to manifest seed entries. */
export async function ingestAll(opts: { force?: boolean; ids?: string[] } = {}): Promise<{ queued: number }> {
  await repairMissingFiles(); // books the user has not supplied stay needs_upload instead of being queued (and failing)
  const rows = await queryRows<{ id: string }>(
    `SELECT id FROM knowledge_sources WHERE acquisition_status IN ('available', 'downloaded') AND deleted_at IS NULL
       AND ($1::boolean OR ingestion_status NOT IN ('ingested')) AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[])) ORDER BY priority, title`,
    [opts.force ?? false, opts.ids ?? null],
  );
  for (const r of rows) await enqueueIngest(r.id, opts.force ? "reindex" : "ingest");
  return { queued: rows.length };
}


// ------------------------------------------------------------------ source management (enable / edit / delete / replace / bulk)
export interface SourcePatch {
  title?: string;
  author?: string | null;
  category?: string;
  publicationYear?: number | null;
  authority?: number;
  notes?: string | null;
  enabled?: boolean;
  /** Clear the "possible duplicate edition" flag and never re-flag this source. */
  notDuplicate?: boolean;
}

/** Edits metadata / enabled flag. Title, author and year are propagated to the chunks, so citations change immediately. */
export async function updateKnowledgeSource(id: string, patch: SourcePatch): Promise<void> {
  const cur = await queryOne<{ id: string; title: string; author: string | null; norm_key: string | null }>("SELECT id, title, author, norm_key FROM knowledge_sources WHERE id = $1", [id]);
  if (!cur) throw new AppError("not_found", "Knowledge source not found.");
  await tx(async (c) => {
    const sets: string[] = [];
    const params: unknown[] = [id];
    const add = (col: string, v: unknown) => (params.push(v), sets.push(`${col} = $${params.length}`));
    if (patch.title !== undefined) add("title", patch.title.trim().slice(0, 300) || cur.title);
    if (patch.author !== undefined) add("author", patch.author?.trim().slice(0, 200) || null);
    if (patch.category !== undefined) add("category", patch.category.trim().toLowerCase().replace(/[^a-z0-9 _-]+/g, "").slice(0, 60) || "general");
    if (patch.publicationYear !== undefined) add("publication_year", patch.publicationYear);
    if (patch.authority !== undefined) add("authority", Math.max(0, Math.min(1, patch.authority)));
    if (patch.notes !== undefined) add("notes", patch.notes?.slice(0, 2000) ?? null);
    if (patch.enabled !== undefined) add("enabled", patch.enabled);
    if (["title", "author", "category", "publicationYear", "authority", "notes"].some((k) => (patch as Record<string, unknown>)[k] !== undefined)) sets.push("user_edited = true");
    if (patch.notDuplicate) {
      sets.push("duplicate_of = NULL");
      if (!cur.norm_key?.includes("|ok:")) add("norm_key", `${cur.norm_key ?? ""}|ok:${id}`);
    }
    if (sets.length) await c.query(`UPDATE knowledge_sources SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, params);
    // citations read title/author/year from the chunk rows: keep them in step with the source
    const cs: string[] = [];
    const cp: unknown[] = [id];
    if (patch.title !== undefined) (cp.push(patch.title.trim().slice(0, 300) || cur.title), cs.push(`title = $${cp.length}`));
    if (patch.author !== undefined) (cp.push(patch.author?.trim().slice(0, 200) || null), cs.push(`author = $${cp.length}`));
    if (patch.publicationYear !== undefined) (cp.push(patch.publicationYear), cs.push(`publication_year = $${cp.length}`));
    if (cs.length) {
      await c.query(`UPDATE knowledge_chunks SET ${cs.join(", ")} WHERE source_id = $1`, cp);
      await c.query(`UPDATE knowledge_documents SET ${cs.join(", ")}, updated_at = now() WHERE source_id = $1`, cp);
    }
  });
  if (patch.title !== undefined || patch.author !== undefined) await markEditionDuplicates(id).catch(() => undefined);
}

/** Hides a source immediately (undo window); the maintenance tick hard-deletes it after `graceSeconds`. */
export async function softDeleteSource(id: string): Promise<void> {
  const r = await query("UPDATE knowledge_sources SET deleted_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL", [id]);
  if (!r.rowCount && !(await queryOne("SELECT 1 FROM knowledge_sources WHERE id = $1", [id]))) throw new AppError("not_found", "Knowledge source not found.");
}

export async function restoreSource(id: string): Promise<void> {
  const r = await query("UPDATE knowledge_sources SET deleted_at = NULL, updated_at = now() WHERE id = $1 AND deleted_at IS NOT NULL", [id]);
  if (!r.rowCount) throw new AppError("not_found", "Nothing to restore — the source was already removed or never deleted.");
}

/** Hard-deletes sources that were soft-deleted more than `graceSeconds` ago. Returns how many. */
export async function purgeSoftDeleted(graceSeconds = 60): Promise<number> {
  const rows = await queryRows<{ id: string }>("SELECT id FROM knowledge_sources WHERE deleted_at IS NOT NULL AND deleted_at < now() - ($1::int * interval '1 second')", [graceSeconds]);
  for (const r of rows) await deleteKnowledgeSource(r.id).catch((e) => logger().warn({ err: (e as Error).message }, "purge failed"));
  return rows.length;
}

export type BulkAction = "enable" | "disable" | "reindex" | "delete" | "restore";

export async function bulkSourceAction(ids: string[], action: BulkAction): Promise<{ affected: number }> {
  const unique = [...new Set(ids)].slice(0, 500);
  if (!unique.length) return { affected: 0 };
  if (action === "enable" || action === "disable") {
    const r = await query("UPDATE knowledge_sources SET enabled = $2, updated_at = now() WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL", [unique, action === "enable"]);
    return { affected: r.rowCount ?? 0 };
  }
  if (action === "delete") {
    const r = await query("UPDATE knowledge_sources SET deleted_at = now(), updated_at = now() WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL", [unique]);
    return { affected: r.rowCount ?? 0 };
  }
  if (action === "restore") {
    const r = await query("UPDATE knowledge_sources SET deleted_at = NULL, updated_at = now() WHERE id = ANY($1::uuid[]) AND deleted_at IS NOT NULL", [unique]);
    return { affected: r.rowCount ?? 0 };
  }
  let n = 0;
  for (const id of unique) {
    const ok = await queryOne("SELECT 1 FROM knowledge_sources WHERE id = $1 AND deleted_at IS NULL AND acquisition_status <> 'needs_upload'", [id]);
    if (ok) {
      await enqueueIngest(id, "reindex");
      n++;
    }
  }
  return { affected: n };
}

/**
 * Replaces the file behind a source with a new version. The previous version stays searchable until the new one is fully indexed
 * (atomic swap); unchanged passages keep their ids and vectors.
 */
export async function replaceSourceFile(id: string, input: { filename: string; buffer: Buffer; mime?: string }): Promise<{ jobId: string }> {
  const src = await queryOne<{ id: string; manifest_id: string | null; local_path: string | null }>("SELECT id, manifest_id, local_path FROM knowledge_sources WHERE id = $1 AND deleted_at IS NULL", [id]);
  if (!src) throw new AppError("not_found", "Knowledge source not found.");
  const { ext } = validateUpload(input.filename, input.mime, input.buffer);
  requestDiskGuard();
  const hash = sha256(input.buffer);
  let stored: string;
  if (src.manifest_id) {
    const rel = `knowledge/sources/${src.manifest_id}${ext}`;
    fs.mkdirSync(path.dirname(resolveLocalPath(rel)), { recursive: true });
    fs.writeFileSync(resolveLocalPath(rel), input.buffer);
    stored = rel;
  } else {
    stored = `data:uploads/${hash.slice(0, 12)}-${safeFileName(input.filename)}`;
    fs.mkdirSync(dataPaths().uploads, { recursive: true });
    fs.writeFileSync(safeJoin(dataPaths().root, stored.slice(5)), input.buffer);
    const old = src.local_path;
    if (old?.startsWith("data:uploads/") && old !== stored) {
      const other = await queryOne("SELECT 1 FROM knowledge_sources WHERE local_path = $1 AND id <> $2", [old, id]);
      if (!other) fs.rmSync(safeJoin(dataPaths().root, old.slice(5)), { force: true });
    }
  }
  await query("UPDATE knowledge_sources SET local_path = $2, acquisition_status = 'available', file_missing_at = NULL, updated_at = now() WHERE id = $1", [id, stored]);
  return { jobId: await enqueueIngest(id, "reindex") };
}

/** Retrieval limited to ONE source — "does the advisor find what I expect in this book?" */
export async function searchWithinSource(id: string, queryText: string, limit = 6) {
  const { retrieveKnowledge } = await import("@/server/rag/retrieve");
  const res = await retrieveKnowledge({ query: queryText, sourceIds: [id], limit, rerank: false, candidates: 30 });
  return { hits: res.evidence.map(toSearchHit), degraded: res.degraded ?? [] };
}

/** Maintenance: vector index upkeep after bulk changes. REINDEX CONCURRENTLY rebuilds the HNSW index without blocking searches. */
export async function reindexVectors(): Promise<{ before: number; after: number; ms: number }> {
  const t0 = Date.now();
  const size = async () => Number((await queryOne<{ n: string }>("SELECT pg_total_relation_size('embeddings') AS n"))!.n);
  const before = await size();
  const client = await (await import("@/server/db")).pool().connect();
  try {
    await client.query("SET maintenance_work_mem = '512MB'");
    await client.query("REINDEX INDEX CONCURRENTLY embeddings_hnsw_idx");
    await client.query("VACUUM (ANALYZE) embeddings");
    await client.query("VACUUM (ANALYZE) knowledge_chunks");
  } finally {
    await client.query("RESET maintenance_work_mem").catch(() => undefined);
    client.release();
  }
  return { before, after: await size(), ms: Date.now() - t0 };
}

/** Estimated cost of adding contextual prefixes to a source that is already indexed. */
export async function contextualEstimate(id: string) {
  const { estimateContextualCost } = await import("@/server/rag/contextual");
  const r = await queryOne<{ chunks: string; avg: string; contextual: boolean; title: string }>(
    "SELECT count(c.id) AS chunks, COALESCE(avg(c.token_count), 380) AS avg, s.contextual, s.title FROM knowledge_sources s LEFT JOIN knowledge_chunks c ON c.source_id = s.id WHERE s.id = $1 GROUP BY s.id",
    [id],
  );
  if (!r) throw new AppError("not_found", "Knowledge source not found.");
  const done = await queryOne<{ n: string }>("SELECT count(*) AS n FROM knowledge_chunks WHERE source_id = $1 AND context_prefix IS NOT NULL", [id]);
  const todo = Math.max(0, Number(r.chunks) - Number(done?.n ?? 0));
  return { title: r.title, alreadyContextual: r.contextual, chunksWithPrefix: Number(done?.n ?? 0), ...estimateContextualCost(todo, Number(r.avg)) };
}

/** Turns contextual retrieval on for one source and re-indexes it (previous version stays searchable until the new one is ready). */
export async function enableContextual(id: string): Promise<string> {
  const r = await query("UPDATE knowledge_sources SET contextual = true, updated_at = now() WHERE id = $1 AND deleted_at IS NULL", [id]);
  if (!r.rowCount) throw new AppError("not_found", "Knowledge source not found.");
  return enqueueIngest(id, "reindex");
}
