import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import * as cheerio from "cheerio";
import pLimit from "p-limit";
import { getDocumentProxy } from "unpdf";
import { env } from "@/server/config";
import { query, queryOne, queryRows } from "@/server/db";
import { logger } from "@/server/log";
import { errorCodeOf, TRANSIENT_FAILURES, type IngestErrorCode } from "@/server/rag/errors";
import { SCAN_LOCK, tryAdvisoryLock } from "@/server/rag/locks";
import { ingestSource } from "@/server/rag/ingest";
import { syncManifest } from "@/server/rag/manifest";
import { isIgnored, matchFile, normaliseStem, titleFromStem, type Candidate, type CatalogEntry, type MatchMethod } from "@/server/rag/match";
import type { Visibility } from "@/shared/types";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const SUPPORTED_EXTENSIONS = [".pdf", ".epub", ".txt", ".md", ".markdown", ".docx", ".html", ".htm"];
/** Formats people commonly have that we cannot read. We say so and never try to convert or de-protect them. */
const UNSUPPORTED_EBOOK = [".mobi", ".azw", ".azw3", ".azw4", ".kfx", ".kpf", ".lit", ".fb2", ".djvu", ".cbz", ".cbr", ".rtf", ".odt", ".pages", ".ibooks", ".acsm"];
const TEMP = /(\.part|\.crdownload|\.download|\.tmp|\.temp)$|^~\$|^\.|^(readme|checklist|license)(\.[a-z]+)?$/i;
const MAX_DEPTH = 6;
const MAX_FILES = 5000;

export type UnknownPolicy = "private" | "public" | "skip";
export interface ScanOptions {
  /** Folder to scan. Default: <KNOWLEDGE_DIR>/sources. */
  dir?: string;
  /** What to do with files that match no catalogue entry. Default: register them as USER_PRIVATE. */
  unknown?: UnknownPolicy;
  /** Take the best candidate when a match is ambiguous (otherwise it is only reported). */
  acceptFuzzy?: boolean;
  /** Retry files whose previous attempt failed for the same content. */
  retryFailed?: boolean;
  /** Files processed in parallel (default 2). */
  concurrency?: number;
  /** Plan only: report what would happen, change nothing. */
  dryRun?: boolean;
  /** Only look at these repo-relative files (the watcher passes just the files that changed). */
  onlyPaths?: string[];
  onProgress?: (p: ScanProgress) => void;
}

export interface ScanProgress {
  total: number;
  done: number;
  current: string[];
  etaSeconds: number | null;
}

export type OutcomeStatus = "added" | "updated" | "partial" | "unchanged" | "duplicate" | "ambiguous" | "failed" | "unsupported" | "skipped";

export interface FileOutcome {
  path: string;
  bytes: number;
  status: OutcomeStatus;
  title?: string;
  sourceId?: string;
  matchedBy?: MatchMethod | "none";
  matchScore?: number;
  candidates?: Candidate[];
  chunks?: number;
  errorCode?: IngestErrorCode;
  message?: string;
  warnings?: string[];
}

export interface ScanReport {
  dir: string;
  startedAt: string;
  finishedAt: string;
  files: number;
  counts: Partial<Record<OutcomeStatus, number>>;
  outcomes: FileOutcome[];
  dryRun: boolean;
  /** Reading-list entries that still have no file. */
  stillMissing: number;
}

export function defaultDropDir(): string {
  return path.join(path.resolve(env().KNOWLEDGE_DIR), "sources");
}

function repoRoot(): string {
  return path.dirname(path.resolve(env().KNOWLEDGE_DIR));
}

function readIgnore(dir: string): string[] {
  try {
    return fs.readFileSync(path.join(dir, ".ingestignore"), "utf8").split("\n");
  } catch {
    return [];
  }
}

interface DropFile {
  abs: string;
  /** repo-relative, forward slashes (what knowledge_sources.local_path stores). */
  rel: string;
  /** relative to the drop folder (for .ingestignore). */
  inner: string;
  ext: string;
  bytes: number;
}

export function listDropFiles(dir = defaultDropDir()): { files: DropFile[]; unsupported: DropFile[] } {
  const files: DropFile[] = [];
  const unsupported: DropFile[] = [];
  if (!fs.existsSync(dir)) return { files, unsupported };
  const ignore = readIgnore(dir);
  const root = repoRoot();
  const walk = (d: string, depth: number) => {
    if (depth > MAX_DEPTH || files.length + unsupported.length >= MAX_FILES) return;
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (ent.name.startsWith(".")) continue;
      const abs = path.join(d, ent.name);
      const inner = path.relative(dir, abs).split(path.sep).join("/");
      if (isIgnored(ent.isDirectory() ? `${inner}/` : inner, ignore)) continue;
      if (ent.isSymbolicLink()) continue; // never follow links out of the folder
      if (ent.isDirectory()) walk(abs, depth + 1);
      else if (ent.isFile()) {
        if (TEMP.test(ent.name)) continue;
        const ext = path.extname(ent.name).toLowerCase();
        const f: DropFile = { abs, rel: path.relative(root, abs).split(path.sep).join("/"), inner, ext, bytes: fs.statSync(abs).size };
        if (SUPPORTED_EXTENSIONS.includes(ext)) files.push(f);
        else if (UNSUPPORTED_EBOOK.includes(ext)) unsupported.push(f);
      }
    }
  };
  walk(dir, 0);
  files.sort((a, b) => a.bytes - b.bytes); // small files first: quick wins + steadier ETA
  return { files, unsupported };
}

export async function hashFile(abs: string): Promise<string> {
  const h = crypto.createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    fs.createReadStream(abs).on("data", (c) => h.update(c)).on("end", () => resolve()).on("error", reject);
  });
  return h.digest("hex");
}

/** Title/author from the file itself (EPUB OPF, PDF info dictionary). Best effort, bounded in time, never throws. */
export async function peekMetadata(abs: string, ext: string): Promise<{ title: string | null; author: string | null; year: number | null }> {
  const empty = { title: null, author: null, year: null };
  const work = (async () => {
    if (ext === ".epub") {
      const zip = await JSZip.loadAsync(fs.readFileSync(abs));
      const container = await zip.file("META-INF/container.xml")?.async("string");
      const opfPath = container ? cheerio.load(container, { xmlMode: true })("rootfile").attr("full-path") : null;
      const opf = opfPath ? await zip.file(opfPath)?.async("string") : null;
      if (!opf) return empty;
      const $ = cheerio.load(opf, { xmlMode: true });
      const first = (n: string) => $(`metadata > dc\\:${n}, metadata ${n}`).first().text().trim() || null;
      const y = (first("date") ?? "").match(/(1[5-9]\d{2}|20\d{2})/);
      return { title: first("title"), author: first("creator"), year: y ? Number(y[1]) : null };
    }
    if (ext === ".pdf") {
      const pdf: any = await getDocumentProxy(new Uint8Array(fs.readFileSync(abs)));
      try {
        const info = ((await pdf.getMetadata())?.info ?? {}) as Record<string, unknown>;
        const t = typeof info.Title === "string" && info.Title.trim().length > 3 && !/^(untitled|microsoft word|document)/i.test(info.Title.trim()) ? info.Title.trim() : null;
        return { title: t, author: typeof info.Author === "string" && info.Author.trim() ? info.Author.trim() : null, year: null };
      } finally {
        await pdf.destroy?.().catch?.(() => undefined);
      }
    }
    return empty;
  })();
  try {
    return await Promise.race([work, new Promise<typeof empty>((r) => setTimeout(() => r(empty), 20_000))]);
  } catch {
    return empty;
  }
}

interface SourceRow {
  id: string;
  manifest_id: string | null;
  title: string;
  author: string | null;
  expected_filename: string | null;
  local_path: string | null;
  file_hash: string | null;
  ingestion_status: string;
  visibility: Visibility;
  last_error: string | null;
}

/** When several files in the folder are the same book (quit.epub + quit.pdf), the best format wins; the rest are reported as ignored duplicates. */
const FORMAT_RANK: Record<string, number> = { ".epub": 0, ".pdf": 1, ".docx": 2, ".html": 3, ".htm": 3, ".md": 4, ".markdown": 4, ".txt": 5 };
export function formatRank(ext: string): number {
  return FORMAT_RANK[ext.toLowerCase()] ?? 9;
}
/** Total order used to pick the winner among candidate files for one reading-list entry (format first, then shortest path, then name). */
export function compareCandidates(a: { ext: string; rel: string }, b: { ext: string; rel: string }): number {
  return formatRank(a.ext) - formatRank(b.ext) || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel);
}

let scanning = false;

/**
 * Scans the drop folder and ingests what is new or changed. Idempotent and resumable: unchanged files are skipped by content hash,
 * duplicates/renames are detected, failures are reported with a reason code and not retried until the file changes (or --retry-failed).
 */
export async function scanFolder(opts: ScanOptions = {}): Promise<ScanReport> {
  if (scanning) throw new Error("A folder scan is already running.");
  scanning = true;
  // The in-memory flag only covers this module instance; the database lock covers the watcher, API routes and CLI (separate instances/processes).
  let releaseScanLock: (() => Promise<void>) | null = null;
  try {
    releaseScanLock = await tryAdvisoryLock(SCAN_LOCK);
  } catch (e) {
    scanning = false;
    throw e;
  }
  if (!releaseScanLock) {
    scanning = false;
    throw new Error("A folder scan is already running.");
  }
  const startedAt = new Date();
  try {
    const dir = path.resolve(opts.dir ?? defaultDropDir());
    const dry = !!opts.dryRun;
    const unknownPolicy = opts.unknown ?? "private";
    await syncManifest(); // makes sure every catalogue entry exists as a row to attach files to (also resets stale "failed: file not found" entries to needs_upload)
    const listed = listDropFiles(dir);
    const only = opts.onlyPaths ? new Set(opts.onlyPaths) : null;
    const files = only ? listed.files.filter((f) => only.has(f.rel)) : listed.files;
    const unsupported = only ? listed.unsupported.filter((f) => only.has(f.rel)) : listed.unsupported;
    const rows = await queryRows<SourceRow>("SELECT id, manifest_id, title, author, expected_filename, local_path, file_hash, ingestion_status, visibility, last_error FROM knowledge_sources");
    const docHashes = await queryRows<{ content_hash: string; source_id: string }>("SELECT content_hash, source_id FROM knowledge_documents");
    // Ledger of files that already failed for a reason inside the file (migration 007): keyed by (path, content hash). It does not depend on the
    // source's status, local_path or the order of jobs — all of which concurrent actors (watcher, queue, bulk runs) legitimately change.
    const ledger = new Map<string, { error_code: string; message: string; source_id: string | null }>();
    for (const r of await queryRows<{ path: string; hash: string; error_code: string; message: string; source_id: string | null }>("SELECT path, hash, error_code, message, source_id FROM kb_failed_files")) ledger.set(`${r.path}\0${r.hash}`, r);
    if (!dry && !opts.onlyPaths) {
      // forget ledger rows of files that are no longer in the folder (a removed corrupt file leaves no residue)
      await query("DELETE FROM kb_failed_files WHERE path LIKE 'knowledge/%' AND NOT (path = ANY($1::text[]))", [listed.files.map((x) => x.rel)]).catch(() => undefined);
    }
    const byId = new Map(rows.map((r) => [r.id, r]));
    const byHash = new Map<string, SourceRow>();
    for (const r of rows) if (r.file_hash) byHash.set(r.file_hash, r);
    for (const d of docHashes) if (!byHash.has(d.content_hash) && byId.has(d.source_id)) byHash.set(d.content_hash, byId.get(d.source_id)!);
    const catalog: Array<CatalogEntry & { sourceId: string }> = rows.filter((r) => r.manifest_id).map((r) => ({ id: r.manifest_id!, sourceId: r.id, title: r.title, author: r.author, expectedFilename: r.expected_filename }));

    const outcomes: FileOutcome[] = unsupported.map((f) => ({
      path: f.rel,
      bytes: f.bytes,
      status: "unsupported" as const,
      errorCode: "unsupported_format" as const,
      message: `${f.ext} is not supported. Convert a DRM-free copy you are entitled to into EPUB or PDF (e.g. with Calibre) and drop that instead.`,
    }));

    // Which other files in the folder are (by file name) the same reading-list entry? Looks at EVERYTHING listed, not just `onlyPaths`, so the
    // watcher (which passes only the file that just changed) still prefers quit.epub over a newly dropped quit.pdf.
    const nameMatches = new Map<string, string | null>();
    const entryOfName = (d: DropFile): string | null => {
      if (!nameMatches.has(d.rel)) {
        const m = matchFile({ stem: path.parse(d.abs).name }, catalog);
        nameMatches.set(d.rel, m.kind === "match" ? m.id : null);
      }
      return nameMatches.get(d.rel)!;
    };
    const rivals = (entryId: string, self: DropFile): DropFile[] => listed.files.filter((o) => o.rel !== self.rel && entryOfName(o) === entryId);

    // ---- plan: hash + decide (cheap), then ingest the work list with bounded concurrency
    const seen = new Map<string, string>(); // hash → first path in this run
    interface Work { file: DropFile; hash: string; sourceId: string | null; match: { method: MatchMethod | "none"; score?: number }; wasIngested: boolean; policy: "match" | "unknown" }
    const work: Work[] = [];
    for (const f of files) {
      let hash: string;
      try {
        hash = await hashFile(f.abs);
      } catch (e) {
        outcomes.push({ path: f.rel, bytes: f.bytes, status: "failed", errorCode: "corrupt", message: `Cannot read the file: ${(e as Error).message}` });
        continue;
      }
      const dupInRun = seen.get(hash);
      if (dupInRun) {
        outcomes.push({ path: f.rel, bytes: f.bytes, status: "duplicate", message: `Identical to ${dupInRun} (same content).` });
        continue;
      }
      seen.set(hash, f.rel);

      // Same path AND same bytes as a file that already failed for a content reason ⇒ skip until the file changes (or --retry-failed).
      // Different bytes (a corrected copy) or a different path are always tried.
      const prior = opts.retryFailed ? undefined : ledger.get(`${f.rel}\0${hash}`);
      if (prior && !TRANSIENT_FAILURES.has(prior.error_code)) {
        const owner = rows.find((r) => r.id === prior.source_id) ?? rows.find((r) => r.local_path === f.rel);
        outcomes.push({ path: f.rel, bytes: f.bytes, status: "failed", sourceId: owner?.id, title: owner?.title, errorCode: prior.error_code as IngestErrorCode, message: `${prior.message} (same file — use --retry-failed to try again).` });
        continue;
      }

      const known = byHash.get(hash);
      if (known) {
        const localExists = known.local_path && !known.local_path.startsWith("data:") && fs.existsSync(path.join(repoRoot(), known.local_path));
        const samePlace = known.local_path === f.rel;
        if (samePlace || !localExists) {
          if (known.ingestion_status === "ingested") {
            if (!samePlace && !dry) await query("UPDATE knowledge_sources SET local_path = $2, file_missing_at = NULL, updated_at = now() WHERE id = $1", [known.id, f.rel]);
            outcomes.push({ path: f.rel, bytes: f.bytes, status: "unchanged", sourceId: known.id, title: known.title, message: samePlace ? "Already ingested (content unchanged)." : "Already ingested — file was moved/renamed; location updated." });
            continue;
          }
          // Not indexed yet (failed for an unrelated reason, or partial): bind the entry to THIS file and (re-)ingest it. Without the rebind a stale
          // local_path (e.g. an earlier quit.epub that never existed) would be re-read and the same "file not found" would happen again.
          if (!samePlace && !dry) await query("UPDATE knowledge_sources SET local_path = $2, acquisition_status = 'available', file_missing_at = NULL, last_error = NULL, updated_at = now() WHERE id = $1", [known.id, f.rel]);
          work.push({ file: f, hash, sourceId: known.id, match: { method: "none" }, wasIngested: false, policy: "match" });
          continue;
        }
        outcomes.push({ path: f.rel, bytes: f.bytes, status: "duplicate", sourceId: known.id, title: known.title, message: `Same content as the already-ingested "${known.title}" (${known.local_path}).` });
        continue;
      }

      // new or changed content → who is it?
      const stem = path.parse(f.abs).name;
      let m = matchFile({ stem }, catalog);
      let meta: { title: string | null; author: string | null; year: number | null } | null = null;
      if (m.kind !== "match" || m.method === "fuzzy") {
        meta = await peekMetadata(f.abs, f.ext);
        if (meta.title) m = matchFile({ stem, metaTitle: meta.title, metaAuthor: meta.author }, catalog);
      }
      if (m.kind === "match" || (m.kind === "ambiguous" && opts.acceptFuzzy)) {
        const pick = m.kind === "match" ? { id: m.id, method: m.method, score: m.score } : { id: m.candidates[0].id, method: "fuzzy" as const, score: m.candidates[0].score };
        const entry = catalog.find((c) => c.id === pick.id)!;
        const row = byId.get(entry.sourceId)!;
        // Several files for ONE book (quit.epub + quit.pdf …): the best format wins, the others are ignored duplicates (never indexed twice).
        const better = rivals(entry.id, f).find((o) => compareCandidates(o, f) < 0);
        if (better) {
          outcomes.push({ path: f.rel, bytes: f.bytes, status: "duplicate", sourceId: entry.sourceId, title: entry.title, matchedBy: pick.method, message: `Ignored — "${entry.title}" is provided by ${better.rel} instead (${better.ext.slice(1).toUpperCase()} is preferred over ${f.ext.slice(1).toUpperCase()}). Remove or fix that file to use this one.` });
          continue;
        }
        const taken = work.find((w) => w.sourceId === entry.sourceId);
        if (taken) {
          outcomes.push({ path: f.rel, bytes: f.bytes, status: "duplicate", sourceId: entry.sourceId, title: entry.title, message: `Ignored — "${entry.title}" is already provided by ${taken.file.rel} in this scan.` });
          continue;
        }
        if (!dry) await query("UPDATE knowledge_sources SET local_path = $2, file_missing_at = NULL, acquisition_status = 'available', last_error = NULL, updated_at = now() WHERE id = $1", [entry.sourceId, f.rel]);
        work.push({ file: f, hash, sourceId: entry.sourceId, match: { method: pick.method, score: pick.score }, wasIngested: row.ingestion_status === "ingested", policy: "match" });
        continue;
      }
      if (m.kind === "ambiguous") {
        outcomes.push({ path: f.rel, bytes: f.bytes, status: "ambiguous", matchedBy: "none", candidates: m.candidates, message: `Could not tell which reading-list book this is. Rename it to its id (e.g. ${m.candidates[0].id}.${f.ext.slice(1)}) or re-run with --accept-fuzzy.` });
        continue;
      }
      // no match → unknown file
      if (unknownPolicy === "skip") {
        outcomes.push({ path: f.rel, bytes: f.bytes, status: "skipped", matchedBy: "none", message: "Not on the reading list (skipped by policy)." });
        continue;
      }
      meta ??= await peekMetadata(f.abs, f.ext);
      let sourceId: string | null = null;
      let wasIngestedUnknown = false;
      if (!dry) {
        const existing = await queryOne<{ id: string; ingestion_status: string }>("SELECT id, ingestion_status FROM knowledge_sources WHERE local_path = $1 AND deleted_at IS NULL", [f.rel]);
        if (existing) {
          sourceId = existing.id;
          wasIngestedUnknown = existing.ingestion_status === "ingested"; // an edited file you dropped earlier is an update, not a new book
        }
        else {
          const visibility: Visibility = unknownPolicy === "public" ? "PUBLIC" : "USER_PRIVATE";
          const title = meta.title ?? titleFromStem(stem);
          const row = await queryOne<{ id: string }>(
            `INSERT INTO knowledge_sources (title, author, category, source_type, visibility, license, provenance, publication_year, authority, acquisition_status, local_path, priority, file_hash)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'available',$10,2,$11) RETURNING id`,
            [title, meta.author, visibility === "USER_PRIVATE" ? "personal" : "general", visibility === "USER_PRIVATE" ? "personal_document" : "book", visibility,
              visibility === "USER_PRIVATE" ? "User-provided" : null, `Dropped into the knowledge folder (${f.rel})`, meta.year, visibility === "USER_PRIVATE" ? 0.6 : 0.6, f.rel, hash],
          );
          sourceId = row!.id;
        }
      }
      work.push({ file: f, hash, sourceId, match: { method: "none" }, wasIngested: wasIngestedUnknown, policy: "unknown" });
    }

    // ---- execute
    const total = work.length;
    let done = 0;
    let doneBytes = 0;
    const totalBytes = work.reduce((n, w) => n + w.file.bytes, 0) || 1;
    const t0 = Date.now();
    const current = new Set<string>();
    const progress = () => {
      const elapsed = (Date.now() - t0) / 1000;
      const eta = doneBytes > 0 && done < total ? Math.round((elapsed / doneBytes) * (totalBytes - doneBytes)) : null;
      opts.onProgress?.({ total, done, current: [...current], etaSeconds: eta });
    };
    progress();
    const limit = pLimit(Math.max(1, Math.min(opts.concurrency ?? 2, 4)));
    await Promise.all(
      work.map((w) =>
        limit(async () => {
          const f = w.file;
          current.add(f.rel);
          progress();
          let outcome: FileOutcome;
          try {
            if (dry || !w.sourceId) {
              outcome = { path: f.rel, bytes: f.bytes, status: "added", sourceId: w.sourceId ?? undefined, matchedBy: w.match.method, matchScore: w.match.score, message: "Would be ingested (dry run)." };
            } else {
              const r = await ingestSource(w.sourceId, { kind: "ingest" });
              const src = await queryOne<{ title: string }>("SELECT title FROM knowledge_sources WHERE id = $1", [w.sourceId]);
              const base = { path: f.rel, bytes: f.bytes, sourceId: w.sourceId, title: src?.title, matchedBy: w.match.method, matchScore: w.match.score, chunks: r.chunks, warnings: r.warnings };
              if (r.status === "failed") outcome = { ...base, status: "failed", errorCode: r.errorCode, message: r.error };
              else if (r.status === "partial") outcome = { ...base, status: "partial", message: r.error ?? "Embeddings incomplete — will be retried automatically." };
              else if (r.status === "skipped" && r.chunks) outcome = { ...base, status: "unchanged", message: "Already up to date." };
              else outcome = { ...base, status: w.wasIngested ? "updated" : "added" };
            }
          } catch (e) {
            outcome = { path: f.rel, bytes: f.bytes, status: "failed", errorCode: errorCodeOf(e), message: (e as Error).message };
          }
          current.delete(f.rel);
          done++;
          doneBytes += f.bytes;
          outcomes.push(outcome);
          progress();
        }),
      ),
    );

    const counts: Partial<Record<OutcomeStatus, number>> = {};
    for (const o of outcomes) counts[o.status] = (counts[o.status] ?? 0) + 1;
    const missing = await queryOne<{ n: string }>("SELECT count(*) AS n FROM knowledge_sources WHERE manifest_id IS NOT NULL AND acquisition_status = 'needs_upload' AND ingestion_status <> 'ingested'");
    const report: ScanReport = {
      dir,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      files: files.length + unsupported.length,
      counts,
      outcomes: outcomes.sort((a, b) => a.path.localeCompare(b.path)),
      dryRun: dry,
      stillMissing: Number(missing?.n ?? 0),
    };
    logger().info({ files: report.files, counts, dryRun: dry }, "knowledge.folderScan");
    return report;
  } finally {
    scanning = false;
    await releaseScanLock?.().catch(() => undefined);
  }
}

// ------------------------------------------------------------------ async job (API / UI)
export interface FolderScanJob {
  id: string;
  status: "running" | "completed" | "failed";
  options: Record<string, unknown>;
  progress: Partial<ScanProgress>;
  report: ScanReport | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

function toJob(r: any): FolderScanJob {
  return { id: r.id, status: r.status, options: r.options, progress: r.progress, report: r.report, error: r.error, startedAt: new Date(r.started_at).toISOString(), finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null };
}

/** Starts a scan in the background and returns immediately; poll getFolderScan(id). One scan at a time. */
export async function startFolderScan(opts: Omit<ScanOptions, "onProgress"> = {}): Promise<{ id: string; alreadyRunning: boolean }> {
  const running = await queryOne<{ id: string }>("SELECT id FROM folder_scans WHERE status = 'running' ORDER BY started_at DESC LIMIT 1");
  if (running && scanning) return { id: running.id, alreadyRunning: true };
  if (running) await query("UPDATE folder_scans SET status = 'failed', error = 'interrupted (server restarted)', finished_at = now() WHERE status = 'running'");
  const row = await queryOne<{ id: string }>("INSERT INTO folder_scans (status, options) VALUES ('running', $1::jsonb) RETURNING id", [JSON.stringify({ ...opts, dir: undefined })]);
  const id = row!.id;
  let last = 0;
  void scanFolder({
    ...opts,
    onProgress: (p) => {
      if (Date.now() - last < 700 && p.done < p.total) return;
      last = Date.now();
      void query("UPDATE folder_scans SET progress = $2::jsonb WHERE id = $1", [id, JSON.stringify(p)]).catch(() => undefined);
    },
  })
    .then((report) => query("UPDATE folder_scans SET status = 'completed', report = $2::jsonb, finished_at = now(), progress = progress || $3::jsonb WHERE id = $1", [id, JSON.stringify(report), JSON.stringify({ done: report.outcomes.length, etaSeconds: 0, current: [] })]))
    .catch((e) => query("UPDATE folder_scans SET status = 'failed', error = $2, finished_at = now() WHERE id = $1", [id, (e as Error).message]));
  return { id, alreadyRunning: false };
}

export async function getFolderScan(id: string): Promise<FolderScanJob | null> {
  const r = await queryOne("SELECT * FROM folder_scans WHERE id = $1", [id]);
  return r ? toJob(r) : null;
}

export async function latestFolderScan(): Promise<FolderScanJob | null> {
  const r = await queryOne("SELECT * FROM folder_scans ORDER BY started_at DESC LIMIT 1");
  return r ? toJob(r) : null;
}

export { normaliseStem };
