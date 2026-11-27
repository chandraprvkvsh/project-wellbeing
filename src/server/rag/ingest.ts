import fs from "node:fs";
import path from "node:path";
import pLimit from "p-limit";
import { aiEnvConfig, embedAndStore } from "@/server/ai";
import { dataPaths, env } from "@/server/config";
import { query, queryOne, queryRows, tx } from "@/server/db";
import { AppError } from "@/server/errors";
import { safeFileName, safeJoin, validateUpload } from "@/server/files/safe";
import { logger } from "@/server/log";
import { createHash } from "node:crypto";
import { sha256 } from "@/server/util/hash";
import { chunkDocument } from "@/server/rag/chunker";
import { chunkingLooksSane, detectLanguage } from "@/server/rag/clean";
import { generateContextPrefixes } from "@/server/rag/contextual";
import { assertFreeDisk, countInvisible, ftsConfigFor, looksLikeInjection, normKey } from "@/server/rag/hygiene";
import { drmError, officeEncryptedReason } from "@/server/rag/drm";
import { errorCodeOf, IngestError, TRANSIENT_FAILURES, type IngestErrorCode } from "@/server/rag/errors";
import { sourceLockKey, tryAdvisoryLock } from "@/server/rag/locks";
import { fetchPublic, MAX_DOWNLOAD_BYTES } from "@/server/rag/download";
import { manifestEntry, resolveManifestLocalPath } from "@/server/rag/manifest";
import { formatFromName, parseBuffer } from "@/server/rag/parsers";
import { stripRunningHeaders, structureText } from "@/server/rag/structure";
import { embeddingText, type Chunk, type FileFormat } from "@/server/rag/types";
import type { Visibility } from "@/shared/types";

export type JobKind = "ingest" | "reindex" | "embed_retry" | "rebuild";
const MAX_ATTEMPTS = 5;
const EMBED_BATCH = 48;
/** Safety bounds for very large documents (a 600-page textbook is ~2k chunks). */
const MAX_CHUNKS_PER_DOC = 8000;
/** Process-wide cap on concurrent embedding requests, shared by every file ingesting in parallel (rate-limit friendly). */
const embedLimit = pLimit(2);

export interface IngestResult {
  sourceId: string;
  jobId: string;
  status: "ingested" | "partial" | "skipped" | "failed";
  documentId?: string;
  chunks: number;
  embedded: number;
  error?: string;
  errorCode?: IngestErrorCode;
  /** Non-fatal quality notes (non-English text, unusual chunking …). */
  warnings?: string[];
}

interface SourceRow {
  id: string;
  manifest_id: string | null;
  title: string;
  author: string | null;
  category: string;
  source_type: string;
  visibility: Visibility;
  source_url: string | null;
  publication_year: number | null;
  local_path: string | null;
  acquisition_status: string;
  large: boolean;
  contextual: boolean;
  deleted_at: Date | null;
}

/** The catalogue (manifest.yaml) says the user must supply this book — whatever acquisition_status says right now and whether or not a URL is on file. */
export function isUserSupplied(src: { manifest_id: string | null }): boolean {
  return manifestEntry(src.manifest_id)?.acquisition_status === "needs_upload";
}

/** `data:`-prefixed paths live under the data dir; everything else is repository-relative (knowledge/sources/…). */
export function resolveLocalPath(p: string): string {
  if (p.startsWith("data:")) return safeJoin(dataPaths().root, p.slice(5));
  return resolveManifestLocalPath(p);
}

// ------------------------------------------------------------------ jobs
export async function createJob(sourceId: string, kind: JobKind = "ingest"): Promise<string> {
  const row = await queryOne<{ id: string }>("INSERT INTO ingestion_jobs (source_id, kind, status) VALUES ($1, $2, 'queued') RETURNING id", [sourceId, kind]);
  return row!.id;
}

async function setJob(jobId: string, patch: { status?: string; stage?: string; progress?: number; error?: string | null; stats?: object; attempts?: number; nextRetryAt?: Date | null }): Promise<void> {
  await query(
    `UPDATE ingestion_jobs SET status = COALESCE($2, status), stage = COALESCE($3, stage), progress = COALESCE($4, progress),
       error = CASE WHEN $5::boolean THEN $6 ELSE error END, stats = COALESCE(stats || $7::jsonb, stats), attempts = COALESCE($8, attempts),
       next_retry_at = CASE WHEN $9::boolean THEN $10 ELSE next_retry_at END, updated_at = now() WHERE id = $1`,
    [jobId, patch.status ?? null, patch.stage ?? null, patch.progress ?? null, patch.error !== undefined, patch.error ?? null, patch.stats ? JSON.stringify(patch.stats) : null, patch.attempts ?? null, patch.nextRetryAt !== undefined, patch.nextRetryAt ?? null],
  );
}

async function setSource(id: string, patch: { ingestion?: string; acquisition?: string; error?: string | null; indexed?: boolean; localPath?: string; title?: string; author?: string | null; year?: number | null; fileHash?: string }): Promise<void> {
  await query(
    `UPDATE knowledge_sources SET ingestion_status = COALESCE($2, ingestion_status), acquisition_status = COALESCE($3, acquisition_status),
       last_error = CASE WHEN $4::boolean THEN $5 ELSE last_error END, last_indexed_at = CASE WHEN $6 THEN now() ELSE last_indexed_at END,
       local_path = COALESCE($7, local_path), author = COALESCE(author, $8), publication_year = COALESCE(publication_year, $9),
       file_hash = COALESCE($10, file_hash), file_missing_at = CASE WHEN $7::text IS NOT NULL OR $6 THEN NULL ELSE file_missing_at END, updated_at = now() WHERE id = $1`,
    [id, patch.ingestion ?? null, patch.acquisition ?? null, patch.error !== undefined, patch.error ?? null, !!patch.indexed, patch.localPath ?? null, patch.author ?? null, patch.year ?? null, patch.fileHash ?? null],
  );
}

// ------------------------------------------------------------------ acquisition + validation
function checkMagic(format: FileFormat, buf: Buffer): void {
  if (buf.length === 0) throw new IngestError("empty", "The file is empty");
  const head = buf.subarray(0, 8);
  if (format === "pdf" && head.subarray(0, 4).toString("latin1") !== "%PDF") throw new IngestError("corrupt", "Not a valid PDF (missing %PDF header)");
  if ((format === "docx" || format === "epub") && !(head[0] === 0x50 && head[1] === 0x4b)) {
    const enc = officeEncryptedReason(buf);
    if (enc) throw drmError(enc);
    throw new IngestError("corrupt", `Not a valid ${format.toUpperCase()} archive`);
  }
  const utf16Bom = (buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff);
  if (["txt", "md", "html", "jats"].includes(format) && !utf16Bom && buf.subarray(0, 4096).includes(0)) throw new IngestError("corrupt", "Text file contains binary data");
}

const EXT_FOR: Record<FileFormat, string> = { pdf: "pdf", epub: "epub", txt: "txt", md: "md", html: "html", docx: "docx", jats: "xml" };

async function acquire(src: SourceRow, force: boolean): Promise<{ buffer: Buffer; filename: string; format: FileFormat }> {
  const entry = manifestEntry(src.manifest_id);
  if (src.local_path) {
    const full = resolveLocalPath(src.local_path);
    if (fs.existsSync(full)) {
      const maxMb = env().MAX_INGEST_FILE_MB;
      const size = fs.statSync(full).size;
      if (size > maxMb * 1048576) throw new IngestError("too_large", `File is ${Math.round(size / 1048576)} MB (limit ${maxMb} MB, set MAX_INGEST_FILE_MB to raise it).`);
      const buffer = fs.readFileSync(full);
      const format = formatFromName(full);
      if (!format) throw new Error(`Unsupported file type: ${path.extname(full)}`);
      return { buffer, filename: path.basename(full), format };
    }
    if (!src.source_url || isUserSupplied(src)) throw new Error(`File not found: ${src.local_path}`);
  }
  if (!src.source_url) throw new Error("Source has no file and no URL — upload your own copy");
  // Copyrighted catalogue entries keep the publisher's page as an informational URL. It is NEVER fetched as if it were the book.
  if (src.acquisition_status === "needs_upload" || isUserSupplied(src)) throw new Error("This source requires you to upload your own legally obtained copy");
  // Cached raw download
  const key = safeFileName(src.manifest_id ?? src.id);
  const dir = safeJoin(path.join(dataPaths().knowledge, "raw"), key);
  const hinted = entry?.format ?? null;
  const cached = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => f.startsWith("source.")) : undefined;
  if (cached && !force) {
    const file = path.join(dir, cached);
    return { buffer: fs.readFileSync(file), filename: cached, format: formatFromName(cached)! };
  }
  const { buffer, contentType, finalUrl } = await fetchPublic(src.source_url, { maxBytes: MAX_DOWNLOAD_BYTES });
  const format = hinted ?? formatFromName(new URL(finalUrl).pathname, contentType) ?? (contentType.startsWith("text/html") ? "html" : "txt");
  checkMagic(format, buffer);
  const filename = `source.${EXT_FOR[format]}`;
  // Big textbooks (50–150 MB PDFs) are ingested but not kept on disk; a forced re-ingest simply downloads them again.
  if (src.large) {
    await setSource(src.id, { acquisition: "downloaded" });
    return { buffer, filename, format };
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), buffer);
  await setSource(src.id, { acquisition: "downloaded", localPath: `data:knowledge/raw/${key}/${filename}` });
  return { buffer, filename, format };
}

// ------------------------------------------------------------------ the pipeline
const sourceLocks = new Set<string>();

/** Messages of "the file this entry points at is not there" (as opposed to a real download/parse failure). */
const MISSING_FILE_RE = /file not found|requires you to upload|no file and no url/i;

/**
 * Deterministic chunk id: the same passage of the same source keeps the same id across re-ingests, so citations stored in old
 * conversations still resolve and unchanged chunks keep their embeddings (no re-embedding cost for an edited book).
 */
export function stableChunkId(sourceId: string, contentHash: string, occurrence: number): string {
  const h = createHash("sha256").update(`${sourceId}:${contentHash}:${occurrence}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export function assignChunkIds(sourceId: string, chunks: Array<{ contentHash: string }>): string[] {
  const seen = new Map<string, number>();
  return chunks.map((c) => {
    const n = seen.get(c.contentHash) ?? 0;
    seen.set(c.contentHash, n + 1);
    return stableChunkId(sourceId, c.contentHash, n);
  });
}

async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new IngestError("timeout", `Reading the file took too long while ${what} (limit ${Math.round(env().INGEST_TIMEOUT_MIN)} min, set INGEST_TIMEOUT_MIN to raise it).`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface BuiltChunk {
  id: string;
  chunk: Chunk;
  prefix: string | null;
  suspicious: boolean;
  text: string; // exactly what gets embedded
}

const CHUNK_COLUMNS = `id, document_id, source_id, chunk_index, content, content_hash, title, author, chapter, section, publication_year, doc_type, visibility, token_count, context_prefix, fts_config, suspicious`;

/** Embeds `items` that lack an up-to-date vector. Returns the first error message (the caller decides whether that is fatal). */
async function embedItems(items: BuiltChunk[], onProgress: (frac: number) => void | Promise<void>, expired: () => boolean): Promise<string | null> {
  for (let i = 0; i < items.length; i += EMBED_BATCH) {
    if (expired()) return "ingest time limit reached — the rest continues on the next retry";
    const b = items.slice(i, i + EMBED_BATCH);
    try {
      await embedLimit(() => embedAndStore(b.map((x) => ({ ownerType: "knowledge_chunk" as const, ownerId: x.id, text: x.text }))));
    } catch (e) {
      return (e as Error).message;
    }
    await onProgress(Math.min(1, (i + b.length) / items.length));
  }
  return null;
}

/** Copies vectors from chunks of the previous version whose embedding text is identical (an edited book re-embeds only what changed). */
async function reuseEmbeddings(sourceId: string, items: BuiltChunk[]): Promise<number> {
  const model = aiEnvConfig().embeddingModel;
  const have = await queryRows<{ owner_id: string; content_hash: string; model: string }>(
    "SELECT owner_id, content_hash, model FROM embeddings WHERE owner_type = 'knowledge_chunk' AND owner_id = ANY($1::uuid[])",
    [items.map((i) => i.id)],
  );
  const current = new Map(have.filter((h) => h.model === model).map((h) => [h.owner_id, h.content_hash]));
  const old = await queryRows<{ owner_id: string; content_hash: string }>(
    "SELECT e.owner_id, e.content_hash FROM embeddings e JOIN knowledge_chunks c ON c.id = e.owner_id WHERE e.owner_type = 'knowledge_chunk' AND c.source_id = $1 AND e.model = $2",
    [sourceId, model],
  );
  if (!old.length) return 0;
  const byHash = new Map(old.map((o) => [o.content_hash, o.owner_id]));
  const newIds: string[] = [];
  const oldIds: string[] = [];
  for (const it of items) {
    const h = sha256(it.text);
    if (current.get(it.id) === h) continue; // already has the right vector
    const src = byHash.get(h);
    if (src && src !== it.id) {
      newIds.push(it.id);
      oldIds.push(src);
    }
  }
  if (!newIds.length) return 0;
  const r = await query(
    `INSERT INTO embeddings (owner_type, owner_id, content_hash, model, embedding)
     SELECT 'knowledge_chunk', m.new_id, e.content_hash, e.model, e.embedding
     FROM unnest($1::uuid[], $2::uuid[]) AS m(new_id, old_id) JOIN embeddings e ON e.owner_type = 'knowledge_chunk' AND e.owner_id = m.old_id
     ON CONFLICT (owner_type, owner_id) DO UPDATE SET content_hash = EXCLUDED.content_hash, model = EXCLUDED.model, embedding = EXCLUDED.embedding`,
    [newIds, oldIds],
  );
  return r.rowCount ?? 0;
}

/**
 * Atomically replaces every document of a source with the new version. Retrieval sees either the whole old version or the whole new
 * one — never zero chunks and never a mix. Vectors of retained chunk ids are untouched; vectors of dropped chunks are removed.
 */
async function swapDocument(sourceId: string, built: BuiltChunk[], doc: { title: string; author: string | null; docType: string; year: number | null; hash: string; rawPath: string | null; format: string; charCount: number; outline: unknown; metadata: Record<string, unknown>; visibility: Visibility; ftsConfig: string }): Promise<string> {
  return tx(async (c) => {
    await c.query("SELECT id FROM knowledge_sources WHERE id = $1 FOR UPDATE", [sourceId]);
    const old = await c.query<{ id: string }>("SELECT id FROM knowledge_chunks WHERE source_id = $1", [sourceId]);
    const keep = new Set(built.map((b) => b.id));
    const drop = old.rows.map((r) => r.id).filter((id) => !keep.has(id));
    if (drop.length) await c.query("DELETE FROM embeddings WHERE owner_type = 'knowledge_chunk' AND owner_id = ANY($1::uuid[])", [drop]);
    const ver = await c.query<{ v: number }>("SELECT COALESCE(max(version), 0) AS v FROM knowledge_documents WHERE source_id = $1", [sourceId]);
    await c.query("DELETE FROM knowledge_documents WHERE source_id = $1", [sourceId]); // chunks cascade
    const d = await c.query<{ id: string }>(
      `INSERT INTO knowledge_documents (source_id, title, author, doc_type, publication_year, content_hash, raw_path, mime_type, char_count, status, structure, metadata, version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'chunked',$10::jsonb,$11::jsonb,$12) RETURNING id`,
      [sourceId, doc.title, doc.author, doc.docType, doc.year, doc.hash, doc.rawPath, doc.format, doc.charCount, JSON.stringify(doc.outline), JSON.stringify(doc.metadata), Number(ver.rows[0].v) + 1],
    );
    const docId = d.rows[0].id;
    const B = 200;
    for (let i = 0; i < built.length; i += B) {
      const b = built.slice(i, i + B);
      await c.query(
        `INSERT INTO knowledge_chunks (${CHUNK_COLUMNS})
         SELECT u.id, $1::uuid, $2::uuid, u.ci, u.content, u.chash, u.title, u.author, u.chapter, u.section, u.year, u.doc_type, $3, u.tokens, u.prefix, $4::regconfig, u.susp
         FROM unnest($5::uuid[], $6::int[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::int[], $14::text[], $15::int[], $16::text[], $17::boolean[])
           AS u(id, ci, content, chash, title, author, chapter, section, year, doc_type, tokens, prefix, susp)`,
        [docId, sourceId, doc.visibility, doc.ftsConfig, b.map((x) => x.id), b.map((x) => x.chunk.index), b.map((x) => x.chunk.content), b.map((x) => x.chunk.contentHash), b.map((x) => x.chunk.title), b.map((x) => x.chunk.author), b.map((x) => x.chunk.chapter), b.map((x) => x.chunk.section), b.map((x) => x.chunk.publicationYear), b.map((x) => x.chunk.docType), b.map((x) => x.chunk.tokenCount), b.map((x) => x.prefix), b.map((x) => x.suspicious)],
      );
    }
    return docId;
  });
}

/**
 * Flags sources that are probably another edition of the same work (same normalised title + author surname). The better one
 * (authority, then size) is preferred in retrieval; the others are only down-weighted — never deleted.
 */
export async function markEditionDuplicates(sourceId: string): Promise<void> {
  const me = await queryOne<{ title: string; author: string | null; norm_key: string | null }>("SELECT title, author, norm_key FROM knowledge_sources WHERE id = $1", [sourceId]);
  if (!me) return;
  if (me.norm_key?.includes("|ok:")) return; // the user said "not a duplicate"
  const key = normKey(me.title, me.author);
  await query("UPDATE knowledge_sources SET norm_key = $2 WHERE id = $1", [sourceId, key]);
  if (key.startsWith("|") || key.length < 6) return;
  const peers = await queryRows<{ id: string; authority: number; chunks: string }>(
    `SELECT s.id, s.authority, (SELECT count(*) FROM knowledge_chunks c WHERE c.source_id = s.id) AS chunks
     FROM knowledge_sources s WHERE s.norm_key = $1 AND s.deleted_at IS NULL AND s.ingestion_status IN ('ingested', 'partial')`,
    [key],
  );
  if (peers.length < 2) {
    await query("UPDATE knowledge_sources SET duplicate_of = NULL WHERE id = ANY($1::uuid[])", [[sourceId, ...peers.map((p) => p.id)]]);
    return;
  }
  const best = [...peers].sort((a, b) => Number(b.authority) - Number(a.authority) || Number(b.chunks) - Number(a.chunks) || a.id.localeCompare(b.id))[0];
  await query("UPDATE knowledge_sources SET duplicate_of = CASE WHEN id = $1 THEN NULL ELSE $1 END WHERE id = ANY($2::uuid[])", [best.id, peers.map((p) => p.id)]);
}

/**
 * download → validate → parse → clean → structure → metadata → chunk → (context) → embed → ATOMIC SWAP → quality-validate.
 * Idempotent: same content ⇒ no duplicate documents/chunks. A changed file replaces the old version atomically, reusing vectors of
 * unchanged passages. Embedding failures keep the chunks and schedule a retry (the previous version stays searchable meanwhile).
 */
export async function ingestSource(sourceId: string, opts: { force?: boolean; jobId?: string; kind?: JobKind } = {}): Promise<IngestResult> {
  const src = await queryOne<SourceRow>("SELECT id, manifest_id, title, author, category, source_type, visibility, source_url, publication_year, local_path, acquisition_status, large, contextual, deleted_at FROM knowledge_sources WHERE id = $1", [sourceId]);
  if (!src) throw new AppError("not_found", "Knowledge source not found.");
  const jobId = opts.jobId ?? (await createJob(sourceId, opts.kind ?? "ingest"));
  if (sourceLocks.has(sourceId)) {
    await setJob(jobId, { status: "queued", stage: "waiting" });
    return { sourceId, jobId, status: "skipped", chunks: 0, embedded: 0, error: "already running" };
  }
  sourceLocks.add(sourceId);
  // In-memory flags only cover THIS module instance; the advisory lock covers the watcher, API routes and CLI (separate instances/processes).
  let releaseDbLock: (() => Promise<void>) | null = null;
  try {
    releaseDbLock = await tryAdvisoryLock(sourceLockKey(sourceId));
  } catch (e) {
    sourceLocks.delete(sourceId);
    throw e;
  }
  if (!releaseDbLock) {
    sourceLocks.delete(sourceId);
    if (opts.jobId) await setJob(jobId, { status: "queued", stage: "waiting" });
    else await query("DELETE FROM ingestion_jobs WHERE id = $1", [jobId]); // a job this call created for nothing
    return { sourceId, jobId, status: "skipped", chunks: 0, embedded: 0, error: "already running" };
  }
  const log = logger().child({ sourceId, jobId });
  const warnings: string[] = [];
  const t0 = performance.now();
  const deadline = Date.now() + env().INGEST_TIMEOUT_MIN * 60_000;
  const left = () => Math.max(5_000, deadline - Date.now());
  const expired = () => Date.now() > deadline;
  let failedHash: string | undefined; // hash of the file content this attempt actually worked on (stored with a failure: "same file" = same path AND same hash)
  const prior = await queryOne<{ attempts: number }>("SELECT attempts FROM ingestion_jobs WHERE id = $1", [jobId]);
  const attempts = (prior?.attempts ?? 0) + 1;
  await setJob(jobId, { status: "running", stage: "download", progress: 0.02, attempts, error: null });
  await setSource(sourceId, { ingestion: "ingesting", error: null });
  try {
    assertFreeDisk(dataPaths().root, env().MIN_FREE_DISK_MB);
    const force = opts.force ?? false;
    const { buffer, filename, format } = await acquire(src, force);

    const hash = sha256(buffer);
    failedHash = hash; // before validation, so even a corrupt file's failure is tied to this exact content
    await setJob(jobId, { stage: "validate", progress: 0.08 });
    checkMagic(format, buffer);
    const existing = await queryOne<{ id: string; status: string }>("SELECT id, status FROM knowledge_documents WHERE source_id = $1 AND content_hash = $2", [sourceId, hash]);
    let documentId: string;
    let idempotent = false;
    const contextualOn = src.contextual || env().CONTEXTUAL_RETRIEVAL;
    const contextualStats = { inputTokens: 0, outputTokens: 0, calls: 0, failed: 0 };

    if (existing && !force && ["embedded", "partial", "chunked"].includes(existing.status)) {
      documentId = existing.id; // idempotent path: same file ⇒ reuse chunks, only (re-)embed what is missing
      idempotent = true;
      await setJob(jobId, { stage: "embed", progress: 0.5 });
    } else {
      await setJob(jobId, { stage: "parse", progress: 0.15 });
      const parsed = await withTimeout(parseBuffer(buffer, format), left(), "parsing");
      await setJob(jobId, { stage: "clean", progress: 0.25 });
      if (format === "pdf") parsed.text = stripRunningHeaders(parsed.pages ?? parsed.text.split("\n\n")).join("\n\n");
      await setJob(jobId, { stage: "structure", progress: 0.32 });
      const doc = structureText({ text: parsed.text, plain: parsed.plain, title: null, author: null, year: src.publication_year ?? parsed.year ?? null });
      if (!doc.sections.length || doc.charCount < 200) throw new IngestError(format === "pdf" ? "scanned_pdf" : "empty", "No readable text could be extracted (scanned/image-only PDFs need OCR, which is not supported).");
      const letters = (doc.sections[0].text.match(/\p{L}/gu)?.length ?? 0) / Math.max(doc.sections[0].text.length, 1);
      if (letters < 0.4) throw new IngestError("garbled_text", "Extracted text looks garbled (mostly non-letters) — the file may use unusual font encodings.");
      const lang = detectLanguage(doc.sections.slice(0, 40).map((x) => x.text).join(" "));
      const ftsConfig = ftsConfigFor(lang.language);
      if (lang.language !== "en") warnings.push("The text does not look English: keyword search uses a language-neutral configuration (no stemming) and retrieval will lean on semantic search.");
      await setJob(jobId, { stage: "metadata", progress: 0.38 });
      const title = src.title;
      const author = src.author ?? parsed.author ?? doc.author ?? null;
      const docType = src.source_type;
      await setJob(jobId, { stage: "chunk", progress: 0.42 });
      const chunks = chunkDocument(doc, { title, author, publicationYear: src.publication_year ?? parsed.year ?? null, docType });
      if (!chunks.length) throw new IngestError("empty", "Chunking produced no chunks.");
      if (chunks.length > MAX_CHUNKS_PER_DOC) throw new IngestError("too_large", `Document produced ${chunks.length} chunks (limit ${MAX_CHUNKS_PER_DOC}); split it into volumes.`);
      const sanity = chunkingLooksSane(doc.charCount, chunks.length, chunks.reduce((n, c) => n + c.tokenCount, 0) / chunks.length);
      if (sanity) warnings.push(`Quality check: ${sanity}.`);

      // ---- hygiene flags + stable ids + previous version info
      const ids = assignChunkIds(sourceId, chunks);
      const flags = chunks.map((c) => looksLikeInjection(c.content));
      const nSuspicious = flags.filter(Boolean).length;
      if (nSuspicious) warnings.push(`${nSuspicious} passage(s) read like instructions aimed at an AI. They were kept but flagged: they rank lower and are always treated as data, never as commands.`);
      const hidden = countInvisible(buffer.toString("utf8", 0, Math.min(buffer.length, 2_000_000)));
      if (hidden > 20) warnings.push(`${hidden} invisible/control characters were removed from the text.`);
      const old = await queryRows<{ id: string; context_prefix: string | null }>("SELECT id, context_prefix FROM knowledge_chunks WHERE source_id = $1", [sourceId]);
      const hadOld = old.length > 0;
      const oldPrefix = new Map(old.map((o) => [o.id, o.context_prefix]));

      // ---- contextual retrieval (opt-in): prefixes for chunks that do not have one yet
      let prefixes = new Map<string, string>();
      if (contextualOn) {
        await setJob(jobId, { stage: "context", progress: 0.45 });
        for (let i = 0; i < ids.length; i++) {
          const p = oldPrefix.get(ids[i]);
          if (p) prefixes.set(ids[i], p);
        }
        const todo = chunks.map((c, i) => ({ id: ids[i], content: c.content, path: [c.chapter ?? "", c.section ?? ""] })).filter((c) => !prefixes.has(c.id));
        if (todo.length) {
          const gen = await generateContextPrefixes({
            title, author, outline: doc.outline.map((o) => o.title), opening: doc.sections.slice(0, 6).map((x) => x.text).join("\n\n"), chunks: todo,
            signal: { expired },
            onProgress: (d, t) => void setJob(jobId, { progress: 0.45 + 0.1 * (d / t) }).catch(() => undefined),
          });
          gen.prefixes.forEach((v, k) => prefixes.set(k, v));
          Object.assign(contextualStats, { inputTokens: gen.usage.inputTokens, outputTokens: gen.usage.outputTokens, calls: gen.usage.calls, failed: gen.failed });
          if (gen.failed) warnings.push(`Contextual retrieval: ${gen.failed} chunk(s) could not get a context prefix (they are indexed normally).`);
        }
      } else prefixes = new Map();

      const built: BuiltChunk[] = chunks.map((c, i) => {
        const prefix = prefixes.get(ids[i]) ?? null;
        return { id: ids[i], chunk: c, prefix, suspicious: flags[i], text: embeddingText({ ...c, contextPrefix: prefix }) };
      });

      // ---- embed BEFORE the swap (the previous version keeps serving searches meanwhile)
      await setJob(jobId, { stage: "embed", progress: 0.55, stats: { chunks: chunks.length, charCount: doc.charCount, format } });
      const reused = await reuseEmbeddings(sourceId, built);
      if (reused) log.info({ reused, total: built.length }, "reused vectors of unchanged passages");
      const embedFailure = await embedItems(built, (f) => setJob(jobId, { progress: 0.55 + 0.4 * f }), expired);
      if (embedFailure && hadOld) {
        // Do not replace a good, searchable version with a half-embedded one: keep the old, retry later.
        const exhausted = attempts >= MAX_ATTEMPTS;
        await setJob(jobId, { status: exhausted ? "failed" : "retry", stage: "embed", error: embedFailure, nextRetryAt: exhausted ? null : new Date(Date.now() + Math.min(3600_000, 30_000 * 2 ** (attempts - 1))) });
        await setSource(sourceId, { ingestion: "partial", error: `Update pending — the previous version stays searchable. ${embedFailure}` });
        log.warn({ attempts, err: embedFailure }, "re-ingest postponed: embeddings failed, previous version kept");
        return { sourceId, jobId, status: "partial", chunks: built.length, embedded: 0, error: embedFailure };
      }

      documentId = await swapDocument(sourceId, built, {
        title, author, docType, year: src.publication_year ?? parsed.year ?? null, hash, rawPath: src.local_path, format, charCount: doc.charCount, outline: doc.outline.slice(0, 500), visibility: src.visibility, ftsConfig,
        metadata: { filename, license: parsed.license ?? null, parsedTitle: doc.title, language: lang.language, pages: parsed.pageCount ?? null, outlineUsed: parsed.outlineUsed ?? null, suspiciousChunks: nSuspicious, contextual: contextualOn, embeddingModel: aiEnvConfig().embeddingModel },
      });
      await setSource(sourceId, { author, year: src.publication_year ?? parsed.year ?? null });
      if (contextualOn && !src.contextual) await query("UPDATE knowledge_sources SET contextual = true WHERE id = $1", [sourceId]);
    }

    // ---- embed whatever still lacks a vector (idempotent path / partial failures) — resumable
    const pending = await queryRows<{ id: string; content: string; title: string; author: string | null; chapter: string | null; section: string | null; publication_year: number | null; doc_type: string | null; context_prefix: string | null }>(
      `SELECT c.id, c.content, c.title, c.author, c.chapter, c.section, c.publication_year, c.doc_type, c.context_prefix FROM knowledge_chunks c
       WHERE c.document_id = $1 AND NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.owner_type = 'knowledge_chunk' AND e.owner_id = c.id AND e.model = $2) ORDER BY c.chunk_index`,
      [documentId, aiEnvConfig().embeddingModel],
    );
    let embedError: string | null = null;
    for (let i = 0; i < pending.length; i += EMBED_BATCH) {
      const b = pending.slice(i, i + EMBED_BATCH);
      try {
        await embedLimit(() => embedAndStore(b.map((r) => ({ ownerType: "knowledge_chunk" as const, ownerId: r.id, text: embeddingText({ title: r.title, author: r.author, chapter: r.chapter, section: r.section, publicationYear: r.publication_year, docType: r.doc_type, content: r.content, contextPrefix: r.context_prefix }) }))));
      } catch (e) {
        embedError = (e as Error).message;
        break;
      }
      await setJob(jobId, { progress: 0.5 + 0.45 * Math.min(1, (i + b.length) / pending.length) });
    }

    // ---- index + quality validation
    await setJob(jobId, { stage: "quality", progress: 0.97 });
    const counts = await queryOne<{ chunks: string; embedded: string; avg_tokens: string }>(
      `SELECT count(*) AS chunks, count(e.id) AS embedded, COALESCE(avg(c.token_count),0) AS avg_tokens FROM knowledge_chunks c
       LEFT JOIN embeddings e ON e.owner_type = 'knowledge_chunk' AND e.owner_id = c.id WHERE c.document_id = $1`,
      [documentId],
    );
    const nChunks = Number(counts!.chunks);
    const nEmbedded = Number(counts!.embedded);
    const stats = { chunks: nChunks, embedded: nEmbedded, avgTokens: Math.round(Number(counts!.avg_tokens)), ms: Math.round(performance.now() - t0), ...(contextualStats.calls ? { contextual: contextualStats } : {}) };
    if (nEmbedded < nChunks) {
      await query("UPDATE knowledge_documents SET status = 'partial', error = $2, updated_at = now() WHERE id = $1", [documentId, embedError ?? "some chunks are not embedded"]);
      const exhausted = attempts >= MAX_ATTEMPTS;
      await setJob(jobId, { status: exhausted ? "failed" : "retry", stage: "embed", error: embedError, stats, nextRetryAt: exhausted ? null : new Date(Date.now() + Math.min(3600_000, 30_000 * 2 ** (attempts - 1))) });
      await setSource(sourceId, { ingestion: exhausted ? "failed" : "partial", error: embedError ?? "embedding incomplete" });
      log.warn({ ...stats, attempts }, "ingest partial: embeddings will be retried");
      return { sourceId, jobId, status: "partial", documentId, chunks: nChunks, embedded: nEmbedded, error: embedError ?? undefined };
    }
    await query("UPDATE knowledge_documents SET status = 'embedded', error = NULL, updated_at = now() WHERE id = $1", [documentId]);
    await setJob(jobId, { status: "completed", stage: "done", progress: 1, stats: { ...stats, warnings }, error: null, nextRetryAt: null });
    await setSource(sourceId, { ingestion: "ingested", error: null, indexed: true, fileHash: hash });
    if (src.local_path) await query("DELETE FROM kb_failed_files WHERE path = $1", [src.local_path]).catch(() => undefined); // it works now (corrected file)
    await markEditionDuplicates(sourceId).catch((e) => log.warn({ err: (e as Error).message }, "duplicate detection failed"));
    // After a big change refresh planner statistics at once: stale stats can flip vector search between the HNSW index and an exact scan.
    if (!idempotent && nChunks >= 300) await query("ANALYZE embeddings").then(() => query("ANALYZE knowledge_chunks")).catch(() => undefined);
    log.info({ ...stats, warnings: warnings.length }, "ingest complete");
    return { sourceId, jobId, status: idempotent && !pending.length ? "skipped" : "ingested", documentId, chunks: nChunks, embedded: nEmbedded, warnings: warnings.length ? warnings : undefined };
  } catch (e) {
    const message = (e as Error).message;
    const errorCode = errorCodeOf(e);
    log.warn({ err: message, errorCode }, "ingest failed");
    const acquisitionFailed = errorCode === "acquisition" || /fetch failed|aborted/i.test(message);
    await setJob(jobId, { status: "failed", error: message, nextRetryAt: null, stats: { errorCode, ...(failedHash ? { fileHash: failedHash } : {}) } });
    // Content failures of a dropped file go on the ledger: "same file" = same path AND same bytes (see migration 007).
    if (failedHash && src.local_path && !src.local_path.startsWith("data:") && !TRANSIENT_FAILURES.has(errorCode)) {
      await query(
        `INSERT INTO kb_failed_files (path, hash, source_id, error_code, message) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (path, hash) DO UPDATE SET source_id = EXCLUDED.source_id, error_code = EXCLUDED.error_code, message = EXCLUDED.message, failed_at = now()`,
        [src.local_path, failedHash, sourceId, errorCode, message.slice(0, 500)],
      ).catch((er) => log.warn({ err: (er as Error).message }, "could not record failed file"));
    }

    // A reading-list book the user simply has not supplied (or whose file was removed) is NOT a failure: it waits for a file.
    if (acquisitionFailed && src.manifest_id && (!src.source_url || isUserSupplied(src)) && MISSING_FILE_RE.test(message)) {
      const hasChunks = (await queryOne<{ n: string }>("SELECT count(*) AS n FROM knowledge_chunks WHERE source_id = $1", [sourceId]))!.n !== "0";
      if (hasChunks) {
        // already indexed: keep serving it, just note that the file is gone (the watcher shows "File missing")
        await query("UPDATE knowledge_sources SET ingestion_status = 'ingested', last_error = $2, file_missing_at = COALESCE(file_missing_at, now()), updated_at = now() WHERE id = $1", [sourceId, message]);
      } else {
        await query(
          `UPDATE knowledge_sources SET acquisition_status = 'needs_upload', ingestion_status = 'not_ingested', local_path = NULL, last_error = NULL,
             file_hash = NULL, file_sig = NULL, file_missing_at = NULL, updated_at = now() WHERE id = $1`,
          [sourceId],
        );
      }
      return { sourceId, jobId, status: "failed", chunks: 0, embedded: 0, error: message, errorCode };
    }
    await setSource(sourceId, { ingestion: "failed", error: message, ...(acquisitionFailed && !src.local_path ? { acquisition: "failed" } : {}) });
    return { sourceId, jobId, status: "failed", chunks: 0, embedded: 0, error: message, errorCode };
  } finally {
    sourceLocks.delete(sourceId);
    await releaseDbLock?.().catch(() => undefined);
  }
}

// ------------------------------------------------------------------ queue (async, retrying)
const limit = pLimit(2);

export async function enqueueIngest(sourceId: string, kind: JobKind = "ingest"): Promise<string> {
  const active = await queryOne<{ id: string }>("SELECT id FROM ingestion_jobs WHERE source_id = $1 AND status IN ('queued','running','retry') ORDER BY created_at DESC LIMIT 1", [sourceId]);
  if (active) return active.id;
  const jobId = await createJob(sourceId, kind);
  await query("UPDATE knowledge_sources SET ingestion_status = 'queued', updated_at = now() WHERE id = $1", [sourceId]);
  void processIngestionQueue().catch((e) => logger().error({ err: (e as Error).message }, "ingestion queue error"));
  return jobId;
}

/** At process start, jobs left 'running' by a crashed/restarted container are resumed. */
export async function recoverInterruptedJobs(): Promise<number> {
  const r = await query("UPDATE ingestion_jobs SET status = 'retry', next_retry_at = now(), updated_at = now() WHERE status = 'running'");
  // a scan that was running when the process died can't be resumed mid-flight; re-running the scan skips everything already done
  await query("UPDATE folder_scans SET status = 'failed', error = 'interrupted (server restarted) — scan again to continue', finished_at = now() WHERE status = 'running'").catch(() => undefined);
  return r.rowCount ?? 0;
}

let draining = false;

/**
 * Atomically claims up to `n` due jobs (queued, or retry whose time has come) by flipping them to 'running' in ONE statement with
 * FOR UPDATE SKIP LOCKED — two drain loops (this process, another module instance, the CLI) can never pick the same job.
 */
export async function claimQueuedJobs(n = 4): Promise<Array<{ id: string; source_id: string; kind: JobKind }>> {
  return queryRows<{ id: string; source_id: string; kind: JobKind }>(
    `UPDATE ingestion_jobs SET status = 'running', stage = 'claimed', updated_at = now()
     WHERE id IN (
       SELECT id FROM ingestion_jobs WHERE status = 'queued' OR (status = 'retry' AND (next_retry_at IS NULL OR next_retry_at <= now()))
       ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING id, source_id, kind`,
    [n],
  );
}

/** Runs due queued/retry jobs. Safe to call repeatedly and from several instances. Returns #jobs processed. */
export async function processIngestionQueue(): Promise<number> {
  if (draining) return 0;
  draining = true;
  let processed = 0;
  try {
    for (;;) {
      const claimed = await claimQueuedJobs(4);
      if (!claimed.length) break;
      // a source being ingested right now (this instance): hand its job back instead of spinning on it
      const busy = claimed.filter((j) => sourceLocks.has(j.source_id));
      for (const j of busy) await query("UPDATE ingestion_jobs SET status = 'queued', stage = 'waiting', updated_at = now() WHERE id = $1", [j.id]);
      const runnable = claimed.filter((j) => !sourceLocks.has(j.source_id));
      if (!runnable.length) break;
      const results = await Promise.all(runnable.map((j) => limit(() => ingestSource(j.source_id, { jobId: j.id, force: j.kind === "reindex" || j.kind === "rebuild" }))));
      const progressed = results.filter((r) => !(r.status === "skipped" && r.error === "already running")).length;
      processed += progressed;
      if (!progressed || processed > 500) break; // everything left is being worked on elsewhere
    }
  } finally {
    draining = false;
  }
  return processed;
}

/** For request-time paths (uploads): a friendly "disk full" API error instead of a late failure. */
export function requestDiskGuard(): void {
  try {
    assertFreeDisk(dataPaths().root, env().MIN_FREE_DISK_MB);
  } catch (e) {
    throw new AppError("disk_full", (e as Error).message);
  }
}

// ------------------------------------------------------------------ uploads
export interface UploadInput {
  filename: string;
  buffer: Buffer;
  mime?: string;
  category?: string;
  visibility?: Visibility;
  title?: string;
  author?: string;
}

function titleFromFilename(name: string): string {
  return path.basename(name, path.extname(name)).replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().replace(/\b\w/g, (m) => m.toUpperCase()) || "Untitled";
}

/** Validates + stores an uploaded file under data/uploads, registers a source and queues ingestion (non-blocking). Safe against double uploads. */
export async function ingestUpload(input: UploadInput): Promise<{ source: { id: string; title: string }; jobId: string; duplicate: boolean }> {
  const { ext } = validateUpload(input.filename, input.mime, input.buffer);
  requestDiskGuard();
  const visibility = input.visibility ?? "USER_PRIVATE";
  const hash = sha256(input.buffer);
  const title = (input.title ?? "").trim() || titleFromFilename(input.filename);
  // The advisory lock serialises "check for this exact file, then insert" so two tabs uploading the same file at once yield ONE source.
  const out = await tx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`upload:${visibility}:${hash}`]);
    const dup = await c.query<{ id: string; title: string }>(
      `SELECT s.id, s.title FROM knowledge_sources s
       WHERE s.visibility = $2 AND s.deleted_at IS NULL AND (s.file_hash = $1 OR EXISTS (SELECT 1 FROM knowledge_documents d WHERE d.source_id = s.id AND d.content_hash = $1)) LIMIT 1`,
      [hash, visibility],
    );
    if (dup.rows[0]) return { id: dup.rows[0].id, title: dup.rows[0].title, duplicate: true };
    const safe = safeFileName(input.filename);
    const stored = `${hash.slice(0, 12)}-${safe}`;
    fs.mkdirSync(dataPaths().uploads, { recursive: true });
    fs.writeFileSync(safeJoin(dataPaths().uploads, stored), input.buffer);
    const row = await c.query<{ id: string }>(
      `INSERT INTO knowledge_sources (title, author, category, source_type, visibility, license, provenance, authority, acquisition_status, local_path, priority, file_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'available',$9,2,$10) RETURNING id`,
      [title, input.author?.trim() || null, input.category?.trim() || "personal", visibility === "USER_PRIVATE" ? "personal_document" : "other", visibility, visibility === "USER_PRIVATE" ? "User-provided" : null, `Uploaded by the user (${ext})`, visibility === "USER_PRIVATE" ? 0.6 : 0.5, `data:uploads/${stored}`, hash],
    );
    return { id: row.rows[0].id, title, duplicate: false };
  });
  const jobId = await enqueueIngest(out.id, "ingest");
  return { source: { id: out.id, title: out.title }, jobId, duplicate: out.duplicate };
}

/** Registers an existing file from disk (CLI `--file`): matches a manifest entry by local_path, else copies into uploads. */
export async function registerLocalFile(file: string, opts: { visibility?: Visibility; category?: string; title?: string; author?: string } = {}): Promise<string> {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error(`File not found: ${file}`);
  // A file dropped into knowledge/sources/ is linked to its manifest entry by exact path or by file stem (= manifest id / declared stem).
  const repoRoot = path.dirname(path.resolve(env().KNOWLEDGE_DIR));
  const rel = path.relative(repoRoot, abs).split(path.sep).join("/");
  if (!rel.startsWith("..")) {
    const stem = path.parse(abs).name;
    const byPath = await queryRows<{ id: string; local_path: string | null; manifest_id: string | null }>("SELECT id, local_path, manifest_id FROM knowledge_sources WHERE manifest_id IS NOT NULL");
    const hit = byPath.find((r) => r.local_path === rel || r.manifest_id === stem || (r.local_path && path.parse(r.local_path).name === stem && !r.local_path.startsWith("data:")));
    if (hit) {
      await query("UPDATE knowledge_sources SET local_path = $2, acquisition_status = 'available', updated_at = now() WHERE id = $1", [hit.id, rel]);
      return hit.id;
    }
  }
  const { source } = await ingestUpload({ filename: path.basename(abs), buffer: fs.readFileSync(abs), visibility: opts.visibility ?? "USER_PRIVATE", category: opts.category, title: opts.title, author: opts.author });
  return source.id;
}

/**
 * Attaches an uploaded file to a reading-list (catalogue) entry — the "Upload" button on a needs_upload row.
 * The file is stored as knowledge/sources/<id>.<ext> (visible in the drop folder, counted by the checklist); if that folder is
 * not writable it goes to data/uploads. Ingestion is queued (non-blocking).
 */
export async function attachUploadToSource(sourceId: string, input: { filename: string; buffer: Buffer; mime?: string }): Promise<{ jobId: string; storedAt: string }> {
  const src = await queryOne<{ id: string; manifest_id: string | null }>("SELECT id, manifest_id FROM knowledge_sources WHERE id = $1", [sourceId]);
  if (!src) throw new AppError("not_found", "Knowledge source not found.");
  const { ext } = validateUpload(input.filename, input.mime, input.buffer);
  requestDiskGuard();
  let stored: string;
  try {
    if (!src.manifest_id) throw new Error("not a catalogue entry");
    const dir = path.join(path.resolve(env().KNOWLEDGE_DIR), "sources");
    fs.mkdirSync(dir, { recursive: true });
    const rel = `knowledge/sources/${src.manifest_id}${ext}`;
    fs.writeFileSync(resolveManifestLocalPath(rel), input.buffer);
    stored = rel;
  } catch {
    const name = `${sha256(input.buffer).slice(0, 12)}-${safeFileName(input.filename)}`;
    fs.mkdirSync(dataPaths().uploads, { recursive: true });
    fs.writeFileSync(safeJoin(dataPaths().uploads, name), input.buffer);
    stored = `data:uploads/${name}`;
  }
  await query("UPDATE knowledge_sources SET local_path = $2, acquisition_status = 'available', updated_at = now() WHERE id = $1", [sourceId, stored]);
  const jobId = await enqueueIngest(sourceId, "ingest");
  return { jobId, storedAt: stored };
}

export function maxUploadBytes(): number {
  return env().MAX_UPLOAD_MB * 1024 * 1024;
}

/** Registers a public web page as a knowledge source (fetched politely at ingest time: robots.txt, size/type limits). */
export async function registerUrl(url: string, opts: { visibility?: Visibility; category?: string; title?: string; author?: string } = {}): Promise<string> {
  const { assertPublicUrl } = await import("@/server/rag/download");
  const u = await assertPublicUrl(url);
  const existing = await queryOne<{ id: string }>("SELECT id FROM knowledge_sources WHERE source_url = $1 AND manifest_id IS NULL AND deleted_at IS NULL", [u.toString()]);
  if (existing) return existing.id;
  const row = await queryOne<{ id: string }>(
    `INSERT INTO knowledge_sources (title, author, category, source_type, visibility, source_url, provenance, authority, acquisition_status, priority)
     VALUES ($1,$2,$3,'web',$4,$5,$6,0.4,'available',3) RETURNING id`,
    [opts.title?.trim() || u.hostname + u.pathname, opts.author ?? null, opts.category ?? "web", opts.visibility ?? "PUBLIC", u.toString(), `Web page added by the user (${u.hostname})`],
  );
  return row!.id;
}
