import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import JSZip from "jszip";
import { dataPaths, env, LOCAL_USER_ID } from "@/server/config";
import { queryRows, queryOne, withReadSnapshot } from "@/server/db";
import { assertDiskSpace } from "@/server/util/disk";
import { safeFileName } from "@/server/files/safe";
import { logger } from "@/server/log";
import { EXPORT_FORMAT, EXPORT_VERSION, sha } from "@/server/data/zip-utils";
import { scrubLiteralSecrets, stripSecrets } from "@/server/data/secrets";

const MAX_PRIVATE_FILE_BYTES = 50 * 1024 * 1024;
const MAX_PRIVATE_TOTAL_BYTES = 250 * 1024 * 1024;

export interface ExportBuild {
  zip: JSZip;
  counts: Record<string, number>;
}

export interface BuildExportOptions {
  /** Include the user's own uploaded (USER_PRIVATE) documents. Default true. */
  includePrivateFiles?: boolean;
}

const CONVERSATION_COLS = "id, title, title_locked, summary, topics, starred, archived, created_at, updated_at";
const MESSAGE_COLS = "id, conversation_id, seq::text AS seq, role, content, status, important, metadata, created_at";
const SUMMARY_COLS = "id, conversation_id, kind, topic, content, topics, from_seq::text AS from_seq, to_seq::text AS to_seq, created_at";
const MEMORY_COLS =
  "id, type, kind, domain, content, source_conversation_id, source_message_id, source, confidence, importance, permanence, expires_at, status, user_confirmed, superseded_by, occurred_at, last_observed_at, created_at, updated_at";
const SOURCE_COLS =
  "id, manifest_id, title, author, category, source_type, visibility, source_url, license, provenance, publication_year, domain, authority, reliability_notes, acquisition_status, ingestion_status, local_path, priority, notes, description, created_at, updated_at";

/** Resolves a knowledge_sources.local_path (absolute or relative) to a file INSIDE the data dir, else null. */
export function resolveOwnedFile(localPath: string | null | undefined): string | null {
  if (!localPath || localPath.includes("\0")) return null;
  const p = dataPaths();
  const roots = [p.uploads, p.knowledge, path.resolve(env().KNOWLEDGE_DIR)];
  // `data:uploads/x.pdf` is the RAG module's convention: a path relative to the data directory.
  const candidates = localPath.startsWith("data:")
    ? [path.resolve(p.root, localPath.slice(5))]
    : path.isAbsolute(localPath)
      ? [localPath]
      : [path.resolve(p.root, localPath), path.resolve(env().KNOWLEDGE_DIR, localPath), path.resolve(process.cwd(), localPath)];
  for (const c of candidates) {
    const full = path.resolve(c);
    if (roots.some((r) => full.startsWith(path.resolve(r) + path.sep)) && fs.existsSync(full) && fs.statSync(full).isFile()) return full;
  }
  return null;
}

async function hashFile(file: string): Promise<string> {
  const h = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    fs.createReadStream(file).on("data", (d) => h.update(d)).on("end", resolve).on("error", reject);
  });
  return h.digest("hex");
}

/**
 * Builds the export archive. Conversations are read one at a time; private files are streamed from disk.
 * Embeddings are intentionally NOT exported (rebuildable from the text), and secrets never are.
 */
export async function buildExportZip(opts: BuildExportOptions = {}): Promise<ExportBuild> {
  // One REPEATABLE READ snapshot for every query: the export is internally consistent even while chats/ingestion keep writing.
  return withReadSnapshot(() => buildExportZipInner(opts));
}

async function buildExportZipInner(opts: BuildExportOptions = {}): Promise<ExportBuild> {
  const zip = new JSZip();
  const checksums: Record<string, string> = {};
  const counts: Record<string, number> = {};
  const addText = (name: string, text: string) => {
    const body = scrubLiteralSecrets(text);
    zip.file(name, body);
    checksums[name] = sha(body);
  };
  const addJson = (name: string, data: unknown) => addText(name, JSON.stringify(data, null, 2));

  // ---- conversations (one file each) -------------------------------------------------------
  const convs = await queryRows<{ id: string }>("SELECT id FROM conversations WHERE user_id = $1 ORDER BY created_at", [LOCAL_USER_ID]);
  let messageCount = 0;
  for (const { id } of convs) {
    const [conversation, messages, summaries, feedback] = await Promise.all([
      queryOne(`SELECT ${CONVERSATION_COLS} FROM conversations WHERE id = $1`, [id]),
      queryRows(`SELECT ${MESSAGE_COLS} FROM messages WHERE conversation_id = $1 ORDER BY seq`, [id]),
      queryRows(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE conversation_id = $1 ORDER BY created_at`, [id]),
      queryRows("SELECT f.id, f.message_id, f.rating, f.comment, f.created_at FROM feedback f JOIN messages m ON m.id = f.message_id WHERE m.conversation_id = $1", [id]),
    ]);
    messageCount += messages.length;
    addJson(`conversations/${id}.json`, stripSecrets({ conversation, messages, summaries, feedback }, false));
  }
  counts.conversations = convs.length;
  counts.messages = messageCount;

  // ---- context ------------------------------------------------------------------------------
  const docs = await queryRows<{ id: string; domain: string; title: string; content: string; current_version: number; updated_at: string; created_at: string }>(
    "SELECT id, domain, title, content, current_version, updated_at, created_at FROM life_context_documents WHERE user_id = $1 ORDER BY domain",
    [LOCAL_USER_ID],
  );
  const contextHistory = [];
  for (const d of docs) {
    addText(`context/${d.domain}.md`, d.content);
    const versions = await queryRows("SELECT version, content, change_summary, source, evidence, created_at FROM life_context_versions WHERE document_id = $1 ORDER BY version", [d.id]);
    contextHistory.push({ slug: d.domain, title: d.title, currentVersion: d.current_version, content: d.content, versions });
  }
  addJson("context/versions.json", contextHistory);
  counts.contextDocs = docs.length;
  const narratives = await queryRows('SELECT batch_id, content, created_at FROM context_narratives WHERE user_id=$1 ORDER BY created_at', [LOCAL_USER_ID]);
  addJson('context/narratives.json', narratives);
  counts.contextNarratives = narratives.length;

  // ---- memories -----------------------------------------------------------------------------
  const memories = await queryRows(`SELECT ${MEMORY_COLS} FROM memories WHERE user_id = $1 ORDER BY created_at`, [LOCAL_USER_ID]);
  const events = await queryRows("SELECT e.id, e.memory_id, e.event_type, e.before, e.after, e.reason, e.created_at FROM memory_events e JOIN memories m ON m.id = e.memory_id WHERE m.user_id = $1 ORDER BY e.created_at", [LOCAL_USER_ID]);
  addJson("memories/memories.json", memories);
  addJson("memories/memory_events.json", events);
  counts.memories = memories.length;
  counts.memoryEvents = events.length;

  // ---- settings / preferences / goals (secrets stripped) ------------------------------------
  const prefs = await queryRows<{ key: string; value: unknown; updated_at: string }>("SELECT key, value, updated_at FROM preferences WHERE user_id = $1 ORDER BY key", [LOCAL_USER_ID]);
  const safePrefs = prefs.filter((p) => !stripSecretsKeyCheck(p.key)).map((p) => ({ key: p.key, value: stripSecrets(p.value), updated_at: p.updated_at }));
  addJson("settings/preferences.json", safePrefs);
  addJson("settings/settings.json", safePrefs.find((p) => p.key === "settings")?.value ?? {});
  addJson("settings/advice.json", safePrefs.filter((p) => p.key.startsWith("advice")));
  addJson("settings/prompts.json", safePrefs.filter((p) => p.key.startsWith("prompt.")));
  const goals = await queryRows(
    "SELECT id, title, description, domain, status, to_char(target_date, 'YYYY-MM-DD') AS target_date, progress, source, created_at, updated_at FROM goals WHERE user_id = $1 ORDER BY created_at",
    [LOCAL_USER_ID],
  );
  addJson("settings/goals.json", goals);
  counts.preferences = safePrefs.length;
  counts.goals = goals.length;

  // ---- knowledge manifest + source metadata + private uploads -------------------------------
  const manifest = path.join(env().KNOWLEDGE_DIR, "manifest.yaml");
  if (fs.existsSync(manifest)) addText("knowledge-manifest/manifest.yaml", await fsp.readFile(manifest, "utf8"));
  const sources = await queryRows<Record<string, unknown> & { id: string; visibility: string; local_path: string | null; title: string }>(`SELECT ${SOURCE_COLS} FROM knowledge_sources ORDER BY created_at`);
  let privateBytes = 0;
  let privateFiles = 0;
  const sourceEntries: Array<Record<string, unknown>> = [];
  for (const s of sources) {
    const entry: Record<string, unknown> = { ...s };
    if (s.visibility === "USER_PRIVATE" && opts.includePrivateFiles !== false) {
      const file = resolveOwnedFile(s.local_path);
      if (file) {
        const size = (await fsp.stat(file)).size;
        if (size <= MAX_PRIVATE_FILE_BYTES && privateBytes + size <= MAX_PRIVATE_TOTAL_BYTES) {
          const entryName = `knowledge-manifest/private/${s.id}-${safeFileName(path.basename(file))}`;
          checksums[entryName] = await hashFile(file);
          zip.file(entryName, fs.createReadStream(file));
          entry.exportedFile = entryName;
          privateBytes += size;
          privateFiles += 1;
        } else entry.exportSkipped = "file too large for export";
      }
    }
    sourceEntries.push(entry);
  }
  addJson("knowledge-manifest/sources.json", sourceEntries);
  counts.knowledgeSources = sources.length;
  counts.privateDocuments = privateFiles;

  // ---- metadata -------------------------------------------------------------------------------
  const migrations = await queryOne<{ n: string }>("SELECT count(*)::text AS n FROM schema_migrations");
  addJson("metadata/checksums.json", checksums);
  const meta = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    schemaVersion: Number(migrations?.n ?? 0),
    createdAt: new Date().toISOString(),
    counts,
    embeddings: "not included — vectors are rebuildable from the exported text (Settings → Rebuild embeddings).",
    secrets: "API keys and other credentials are never exported.",
    entries: Object.keys(checksums).length,
  };
  zip.file("metadata/export.json", JSON.stringify(meta, null, 2));
  logger().info({ counts }, "export built");
  return { zip, counts };
}

function stripSecretsKeyCheck(key: string): boolean {
  return Object.keys(stripSecrets({ [key]: 1 })).length === 0;
}

export async function exportToBuffer(opts?: BuildExportOptions): Promise<Buffer> {
  const { zip } = await buildExportZip(opts);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } });
}

/** Streams the archive to disk (constant memory for the output side). */
export async function writeExportFile(dir: string, fileName?: string, opts?: BuildExportOptions): Promise<{ path: string; bytes: number; counts: Record<string, number> }> {
  await fsp.mkdir(dir, { recursive: true });
  // the archive is written to disk: refuse early (with a clear message) instead of failing halfway on a full disk
  await assertDiskSpace(100 * 1024 * 1024, "writing the export");
  const name = safeFileName(fileName ?? `project-wellbeing-export-${new Date().toISOString().replace(/[:.]/g, "-")}.zip`);
  const target = path.join(dir, name);
  const tmp = `${target}.partial`;
  const { zip, counts } = await buildExportZip(opts);
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(tmp, { mode: 0o600 });
    zip.generateNodeStream({ streamFiles: true, compression: "DEFLATE" }).on("error", reject).pipe(out).on("finish", resolve).on("error", reject);
  });
  await fsp.rename(tmp, target);
  return { path: target, bytes: (await fsp.stat(target)).size, counts };
}
