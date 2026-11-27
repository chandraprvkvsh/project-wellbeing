import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { env } from "@/server/config";
import { queryRows, tx, query } from "@/server/db";
import { safeJoin } from "@/server/files/safe";

/** knowledge/manifest.yaml entry (manifest fields + optional quality metadata). */
export const ManifestEntrySchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  title: z.string().min(1),
  author: z.string().nullish(),
  category: z.string().min(1),
  source_url: z.string().url().nullish(),
  license: z.string().nullish(),
  acquisition_status: z.enum(["available", "needs_upload"]),
  local_path: z.string().nullish(),
  priority: z.number().int().min(1).max(5).default(3),
  notes: z.string().nullish(),
  // optional
  source_type: z.enum(["book", "paper", "essay", "article", "report", "web", "other"]).default("book"),
  publication_year: z.number().int().nullish(),
  authority: z.number().min(0).max(1).nullish(),
  description: z.string().nullish(),
  provenance: z.string().nullish(),
  reliability_notes: z.string().nullish(),
  seed: z.boolean().default(false),
  format: z.enum(["pdf", "epub", "txt", "md", "html", "docx", "jats"]).nullish(),
  domain: z.string().nullish(),
  // reading-list metadata (scale-up)
  tier: z.number().int().min(1).max(3).nullish(),
  expected_filename: z.string().nullish(),
  formats_ok: z.array(z.string()).nullish(),
  edition_note: z.string().nullish(),
  isbn: z.string().nullish(), // never invented — only filled when verified
  /** Big download (e.g. 50–150 MB textbook PDF): ingested, then not kept in the raw cache. */
  large: z.boolean().default(false),
});
export type ManifestEntry = z.infer<typeof ManifestEntrySchema>;

export function manifestPath(): string {
  return path.join(env().KNOWLEDGE_DIR, "manifest.yaml");
}

export function loadManifest(file = manifestPath()): ManifestEntry[] {
  if (!fs.existsSync(file)) return [];
  const raw = YAML.parse(fs.readFileSync(file, "utf8"));
  const list = z.array(ManifestEntrySchema).parse(raw ?? []);
  const ids = new Set<string>();
  for (const e of list) {
    if (ids.has(e.id)) throw new Error(`Duplicate manifest id: ${e.id}`);
    ids.add(e.id);
  }
  return list;
}

/** Repo-relative manifest paths (e.g. knowledge/sources/x.pdf) resolve against the parent of KNOWLEDGE_DIR. */
export function resolveManifestLocalPath(rel: string): string {
  return safeJoin(path.dirname(path.resolve(env().KNOWLEDGE_DIR)), rel);
}

const SOURCE_EXTENSIONS = [".pdf", ".epub", ".txt", ".md", ".markdown", ".docx", ".html", ".htm"];

/**
 * The manifest declares e.g. `knowledge/sources/sample-guide.pdf`, but the user's own copy may be an EPUB/DOCX/…:
 * any supported extension with the same file stem counts. Returns the repo-relative path that actually exists.
 */
export function findLocalFile(rel: string): string | null {
  const parsed = path.parse(rel);
  for (const ext of [parsed.ext.toLowerCase(), ...SOURCE_EXTENSIONS]) {
    const candidate = path.posix.join(parsed.dir.split(path.sep).join("/"), parsed.name + ext);
    try {
      if (fs.existsSync(resolveManifestLocalPath(candidate))) return candidate;
    } catch {
      /* path outside the allowed root */
    }
  }
  return null;
}

const DEFAULT_AUTHORITY: Record<string, number> = { paper: 0.9, report: 0.85, book: 0.75, essay: 0.65, article: 0.45, web: 0.35, other: 0.5 };

/**
 * Upserts knowledge/manifest.yaml into knowledge_sources (keyed by manifest_id). Idempotent. Never downgrades the
 * state of a source that has already been downloaded/ingested. A needs_upload entry whose local_path exists on disk
 * becomes `available` (drop the file in, run one command).
 */
export async function syncManifest(): Promise<{ created: number; updated: number; total: number }> {
  const entries = loadManifest();
  let created = 0;
  let updated = 0;
  await tx(async (c) => {
    for (const e of entries) {
      const found = e.local_path ? findLocalFile(e.local_path) : null;
      const wanted = found ? "available" : e.acquisition_status;
      const params = [
        e.id, e.title, e.author ?? null, e.category, e.source_type, e.source_url ?? null, e.license ?? null, e.provenance ?? null,
        e.publication_year ?? null, e.domain ?? null, e.authority ?? DEFAULT_AUTHORITY[e.source_type] ?? 0.5, e.reliability_notes ?? null,
        wanted, found ?? e.local_path ?? null, e.priority, e.notes ?? null, e.description ?? null,
        e.tier ?? null, e.expected_filename ?? null, e.formats_ok ?? null, e.edition_note ?? null, e.large,
      ];
      const res = await c.query<{ inserted: boolean }>(
        `INSERT INTO knowledge_sources (manifest_id, title, author, category, source_type, source_url, license, provenance, publication_year, domain,
            authority, reliability_notes, acquisition_status, local_path, priority, notes, description,
            tier, expected_filename, formats_ok, edition_note, large)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
         ON CONFLICT (manifest_id) DO UPDATE SET
           -- fields you can edit on the Knowledge page keep YOUR values once edited (user_edited)
           title = CASE WHEN knowledge_sources.user_edited THEN knowledge_sources.title ELSE EXCLUDED.title END,
           author = CASE WHEN knowledge_sources.user_edited THEN knowledge_sources.author ELSE EXCLUDED.author END,
           category = CASE WHEN knowledge_sources.user_edited THEN knowledge_sources.category ELSE EXCLUDED.category END,
           publication_year = CASE WHEN knowledge_sources.user_edited THEN knowledge_sources.publication_year ELSE EXCLUDED.publication_year END,
           authority = CASE WHEN knowledge_sources.user_edited THEN knowledge_sources.authority ELSE EXCLUDED.authority END,
           notes = CASE WHEN knowledge_sources.user_edited THEN knowledge_sources.notes ELSE EXCLUDED.notes END,
           source_type = EXCLUDED.source_type,
           source_url = EXCLUDED.source_url, license = EXCLUDED.license, provenance = EXCLUDED.provenance,
           domain = EXCLUDED.domain,
           reliability_notes = EXCLUDED.reliability_notes, priority = EXCLUDED.priority, description = EXCLUDED.description,
           tier = EXCLUDED.tier, expected_filename = EXCLUDED.expected_filename, formats_ok = EXCLUDED.formats_ok,
           edition_note = EXCLUDED.edition_note, large = EXCLUDED.large,
           local_path = COALESCE(EXCLUDED.local_path, knowledge_sources.local_path),
           acquisition_status = CASE
             WHEN knowledge_sources.acquisition_status IN ('downloaded') THEN knowledge_sources.acquisition_status
             WHEN knowledge_sources.ingestion_status IN ('ingested','partial','ingesting','queued') AND EXCLUDED.acquisition_status = 'needs_upload' THEN knowledge_sources.acquisition_status
             ELSE EXCLUDED.acquisition_status END,
           updated_at = now()
         RETURNING (xmax = 0) AS inserted`,
        params,
      );
      if (res.rows[0]?.inserted) created++;
      else updated++;
    }
  });
  await repairMissingFiles();
  return { created, updated, total: entries.length };
}

/**
 * Reading-list books the user has not supplied (or whose file is gone) must wait as `needs_upload` — never sit in `failed`, and never keep a
 * path/hash that points at a file that is not there (a stale hash makes a later, different file look like "the same file that failed").
 * Only "you supply it" entries (no URL, or the catalogue says needs_upload — their URL is just the publisher's page) with NO indexed content are touched; indexed books are the watcher's business ("File missing").
 * Idempotent; runs on every manifest sync, bulk ingest and folder scan.
 */
export async function repairMissingFiles(): Promise<number> {
  const rows = await queryRows<{ id: string; manifest_id: string; local_path: string; source_url: string | null }>(
    `SELECT s.id, s.manifest_id, s.local_path, s.source_url FROM knowledge_sources s
     WHERE s.manifest_id IS NOT NULL AND s.deleted_at IS NULL AND s.local_path IS NOT NULL AND s.local_path NOT LIKE 'data:%'
       AND s.ingestion_status NOT IN ('ingesting', 'queued')
       AND NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.source_id = s.id)`,
  );
  const userSupplied = new Map(loadManifest().map((e) => [e.id, e.acquisition_status === "needs_upload"]));
  const gone = rows.filter((r) => {
    // downloadable entries re-download on demand; only "you supply it" entries (no URL, or the catalogue says needs_upload) are reset
    if (r.source_url && !userSupplied.get(r.manifest_id)) return false;
    try {
      return !fs.existsSync(resolveManifestLocalPath(r.local_path));
    } catch {
      return true;
    }
  });
  if (!gone.length) return 0;
  const r = await query(
    `UPDATE knowledge_sources SET acquisition_status = 'needs_upload', ingestion_status = 'not_ingested', local_path = NULL, last_error = NULL,
       file_hash = NULL, file_sig = NULL, file_missing_at = NULL, updated_at = now() WHERE id = ANY($1::uuid[])`,
    [gone.map((g) => g.id)],
  );
  return r.rowCount ?? 0;
}

/** Manifest entry for a manifest_id (format hints etc.), or undefined. */
export function manifestEntry(id: string | null | undefined): ManifestEntry | undefined {
  if (!id) return undefined;
  return loadManifest().find((e) => e.id === id);
}
