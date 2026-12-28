import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ImportResponse } from "@/shared/api";
import { CONTEXT_DOC_SLUGS, CONTEXT_DOC_TITLES, type ContextDocSlug } from "@/shared/types";
import { AppError } from "@/server/errors";
import { dataPaths, LOCAL_USER_ID } from "@/server/config";
import { queryRows, tx } from "@/server/db";
import { safeFileName } from "@/server/files/safe";
import { logger } from "@/server/log";
import { assertDiskSpace } from "@/server/util/disk";
import { EXPORT_FORMAT, EXPORT_VERSION, loadSafeZip, sha } from "@/server/data/zip-utils";
import { isSecretKey, stripSecrets } from "@/server/data/secrets";
import { ensureContextDocsSafe, reindexAfterImport, saveContextVersion } from "@/server/data/integrations";

/* ------------------------------------------------------------------ schemas */
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "invalid id");
const ts = z.string().refine((s) => !Number.isNaN(Date.parse(s)), "invalid timestamp");
const tsOpt = ts.nullable().optional();
const meta = z.record(z.string(), z.unknown());
const big = z.union([z.string().regex(/^\d+$/), z.number().int()]).nullable().optional();
const unit = z.number().min(0).max(1);

const MetaSchema = z.object({ format: z.literal(EXPORT_FORMAT), version: z.number().int().min(1).max(EXPORT_VERSION), schemaVersion: z.number().int().optional(), createdAt: ts.optional() }).passthrough();
const ChecksumsSchema = z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/));

const ConversationFileSchema = z.object({
  conversation: z.object({
    id: uuid,
    title: z.string().max(500),
    title_locked: z.boolean().optional().default(false),
    summary: z.string().nullable().optional(),
    topics: z.array(z.string()).optional().default([]),
    starred: z.boolean().optional().default(false),
    archived: z.boolean().optional().default(false),
    created_at: ts,
    updated_at: ts,
  }),
  messages: z.array(
    z.object({
      id: uuid,
      conversation_id: uuid,
      seq: big,
      role: z.enum(["user", "assistant", "system"]),
      content: z.string(),
      status: z.enum(["streaming", "complete", "error", "cancelled"]).default("complete"),
      important: z.boolean().optional().default(false),
      metadata: meta.optional().default({}),
      created_at: ts,
    }),
  ),
  summaries: z
    .array(
      z.object({
        id: uuid,
        conversation_id: uuid,
        kind: z.enum(["rolling", "topic", "conversation"]),
        topic: z.string().nullable().optional(),
        content: z.string(),
        topics: z.array(z.string()).optional().default([]),
        from_seq: big,
        to_seq: big,
        created_at: ts,
      }),
    )
    .default([]),
  feedback: z.array(z.object({ id: uuid, message_id: uuid, rating: z.enum(["up", "down"]), comment: z.string().nullable().optional(), created_at: ts })).default([]),
});

const StatementKinds = ["FACT", "PREFERENCE", "GOAL", "BELIEF", "INFERENCE", "HYPOTHESIS", "TEMPORARY_STATE"] as const;
const MemorySchema = z.object({
  id: uuid,
  type: z.enum(["episodic", "semantic"]),
  kind: z.enum(StatementKinds),
  domain: z.string().nullable().optional(),
  content: z.string().min(1),
  source_conversation_id: uuid.nullable().optional(),
  source_message_id: uuid.nullable().optional(),
  source: z.string().default("conversation"),
  confidence: unit,
  importance: unit,
  permanence: z.enum(["long_term", "medium_term", "temporary"]),
  expires_at: tsOpt,
  status: z.enum(["candidate", "active", "disabled", "superseded", "rejected"]),
  user_confirmed: z.boolean().default(false),
  superseded_by: uuid.nullable().optional(),
  occurred_at: tsOpt,
  last_observed_at: ts,
  created_at: ts,
  updated_at: ts,
});
const MemoryEventSchema = z.object({
  id: uuid,
  memory_id: uuid.nullable(),
  event_type: z.enum(["created", "edited", "confirmed", "rejected", "disabled", "enabled", "superseded", "deleted", "auto_saved", "expired", "reinforced"]),
  before: z.unknown().nullable().optional(),
  after: z.unknown().nullable().optional(),
  reason: z.string().nullable().optional(),
  created_at: ts,
});

const ContextHistorySchema = z.array(
  z.object({
    slug: z.string(),
    title: z.string().optional(),
    currentVersion: z.number().int().optional(),
    content: z.string().optional(),
    versions: z.array(z.object({ version: z.number().int(), content: z.string(), change_summary: z.string().nullable().optional(), source: z.string().optional(), evidence: z.unknown().optional(), created_at: tsOpt })),
  }),
);

const PreferencesSchema = z.array(z.object({ key: z.string().min(1).max(200), value: z.unknown(), updated_at: tsOpt }));
const GoalsSchema = z.array(
  z.object({
    id: uuid,
    title: z.string().min(1),
    description: z.string().nullable().optional(),
    domain: z.string().nullable().optional(),
    status: z.enum(["active", "paused", "achieved", "abandoned"]),
    target_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/).nullable().optional(),
    progress: unit,
    source: z.string().default("manual"),
    created_at: ts,
    updated_at: ts,
  }),
);
const SourcesSchema = z.array(
  z
    .object({
      id: uuid,
      title: z.string(),
      author: z.string().nullable().optional(),
      category: z.string().default("general"),
      source_type: z.string().default("personal_document"),
      visibility: z.enum(["PUBLIC", "USER_PRIVATE"]),
      source_url: z.string().regex(/^https?:\/\//i, "source_url must be http(s)").nullable().optional(),
      license: z.string().nullable().optional(),
      provenance: z.string().nullable().optional(),
      publication_year: z.number().int().nullable().optional(),
      domain: z.string().nullable().optional(),
      authority: unit.default(0.5),
      reliability_notes: z.string().nullable().optional(),
      priority: z.number().int().default(3),
      notes: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      exportedFile: z.string().optional(),
    })
    .passthrough(),
);

const SOURCE_TYPES = ["book", "paper", "essay", "article", "report", "web", "note", "personal_document", "other"];

/* ------------------------------------------------------------------ helpers */
async function readJson<T>(zip: import("jszip"), name: string, schema: z.ZodType<T>, warnings: string[], optional = true): Promise<T | null> {
  const f = zip.file(name);
  if (!f) {
    if (!optional) throw new AppError("bad_request", `Archive is missing ${name}.`);
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await f.async("string"));
  } catch {
    throw new AppError("bad_request", `${name} is not valid JSON.`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AppError("validation_failed", `${name} is invalid: ${issue.path.join(".")} ${issue.message}`);
  }
  void warnings;
  return parsed.data;
}

const n = (r: { rowCount: number | null }) => r.rowCount ?? 0;

/* ------------------------------------------------------------------ main */
/**
 * Imports an export archive. Idempotent: rows are matched by id (existing rows are left untouched), context
 * documents gain NEW versions only for content not already present. Re-importing the same archive adds nothing.
 */
export async function importExportZip(buf: Buffer | Uint8Array): Promise<ImportResponse> {
  const warnings: string[] = [];
  // private documents are written to disk during import: refuse early when the disk cannot hold the archive twice over
  await assertDiskSpace(buf.length * 2, "the import");
  const { zip, names } = await loadSafeZip(buf);

  const meta = await readJson(zip, "metadata/export.json", MetaSchema, warnings, false);
  void meta;
  const checksums = (await readJson(zip, "metadata/checksums.json", ChecksumsSchema, warnings, false))!;
  // integrity: every listed entry must exist and hash-match; every data entry must be listed
  for (const [name, expected] of Object.entries(checksums)) {
    const f = zip.file(name);
    if (!f) throw new AppError("bad_request", `Archive is missing listed entry ${name}.`);
    const actual = sha(await f.async("uint8array"));
    if (actual !== expected) throw new AppError("bad_request", `Checksum mismatch for ${name}; the archive is corrupted or was modified.`);
  }
  for (const name of names) {
    if (!name.startsWith("metadata/") && !(name in checksums)) warnings.push(`Ignored unlisted entry ${name}.`);
  }

  // ---- parse everything first (nothing is written if any entry is malformed) ---------------
  const convFiles: Array<z.infer<typeof ConversationFileSchema>> = [];
  for (const name of names.filter((x) => /^conversations\/[^/]+\.json$/.test(x) && x in checksums)) {
    const c = await readJson(zip, name, ConversationFileSchema, warnings, false);
    if (c) convFiles.push(c);
  }
  const memories = (await readJson(zip, "memories/memories.json", z.array(MemorySchema), warnings)) ?? [];
  const memoryEvents = (await readJson(zip, "memories/memory_events.json", z.array(MemoryEventSchema), warnings)) ?? [];
  const contextHistory = (await readJson(zip, "context/versions.json", ContextHistorySchema, warnings)) ?? [];
  const narratives = checksums['context/narratives.json'] ? (await readJson(zip, 'context/narratives.json', z.array(z.object({ batch_id: uuid, content: z.string().max(1_500_000), created_at: tsOpt })), warnings)) ?? [] : [];
  const prefs = (await readJson(zip, "settings/preferences.json", PreferencesSchema, warnings)) ?? [];
  const goals = (await readJson(zip, "settings/goals.json", GoalsSchema, warnings)) ?? [];
  const sources = ((await readJson(zip, "knowledge-manifest/sources.json", SourcesSchema, warnings)) ?? []).filter((s) => s.visibility === "USER_PRIVATE");

  // ---- private files → data/uploads (cleaned up if the transaction fails) -------------------
  const uploads = dataPaths().uploads;
  await fs.mkdir(uploads, { recursive: true });
  const writtenFiles: string[] = [];
  const restoredPath = new Map<string, string>();
  for (const s of sources) {
    const entry = s.exportedFile;
    if (!entry || !(entry in checksums) || !entry.startsWith("knowledge-manifest/private/")) continue;
    const data = await zip.file(entry)!.async("nodebuffer");
    const target = path.join(uploads, `${s.id}-${safeFileName(path.basename(entry))}`.slice(0, 200));
    try {
      await fs.writeFile(target, data, { flag: "wx", mode: 0o600 });
      writtenFiles.push(target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    restoredPath.set(s.id, `data:uploads/${path.basename(target)}`); // same convention the RAG module uses
  }

  const result: ImportResponse["imported"] = { conversations: 0, messages: 0, memories: 0, contextDocs: 0, preferences: 0, goals: 0 };
  const newMemoryIds: string[] = [];
  let newSources = 0;
  try {
    await tx(async (c) => {
      for (const source of narratives) await c.query('INSERT INTO context_narratives (batch_id,user_id,content,created_at) VALUES ($1,$2,$3,COALESCE($4::timestamptz,now())) ON CONFLICT DO NOTHING', [source.batch_id, LOCAL_USER_ID, source.content, source.created_at ?? null]);
      // conversations + messages + summaries + feedback
      for (const f of convFiles) {
        const k = f.conversation;
        result.conversations += n(
          await c.query(
            `INSERT INTO conversations (id, user_id, title, title_locked, summary, topics, starred, archived, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
            [k.id, LOCAL_USER_ID, k.title, k.title_locked, k.summary ?? null, k.topics, k.starred, k.archived, k.created_at, k.updated_at],
          ),
        );
        const ordered = [...f.messages].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
        for (const m of ordered) {
          result.messages += n(
            await c.query(
              `INSERT INTO messages (id, conversation_id, role, content, status, important, metadata, created_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8) ON CONFLICT DO NOTHING`,
              [m.id, k.id, m.role, m.content, m.status === "streaming" ? "cancelled" : m.status, m.important, JSON.stringify(stripSecrets(m.metadata, false)), m.created_at],
            ),
          );
        }
        // summaries refer to message `seq` values, which are regenerated on insert: remap old → new.
        const seqRows = await c.query<{ id: string; seq: string }>("SELECT id, seq::text AS seq FROM messages WHERE conversation_id = $1", [k.id]);
        const newSeqById = new Map(seqRows.rows.map((r) => [r.id, r.seq]));
        const seqMap = new Map<string, string>();
        for (const m of f.messages) if (m.seq != null && newSeqById.has(m.id)) seqMap.set(String(m.seq), newSeqById.get(m.id)!);
        for (const s of f.summaries) {
          await c.query(
            `INSERT INTO conversation_summaries (id, conversation_id, kind, topic, content, topics, from_seq, to_seq, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
            [s.id, k.id, s.kind, s.topic ?? null, s.content, s.topics, s.from_seq != null ? (seqMap.get(String(s.from_seq)) ?? null) : null, s.to_seq != null ? (seqMap.get(String(s.to_seq)) ?? null) : null, s.created_at],
          );
        }
        for (const fb of f.feedback) {
          await c.query(
            `INSERT INTO feedback (id, message_id, rating, comment, created_at)
             SELECT $1,$2,$3,$4,$5 WHERE EXISTS (SELECT 1 FROM messages WHERE id = $2) ON CONFLICT DO NOTHING`,
            [fb.id, fb.message_id, fb.rating, fb.comment ?? null, fb.created_at],
          );
        }
      }

      // memories (FKs to conversations/messages are nulled if the target isn't present)
      for (const m of memories) {
        const r = await c.query(
          `INSERT INTO memories (id, user_id, type, kind, domain, content, source_conversation_id, source_message_id, source, confidence, importance,
                                 permanence, expires_at, status, user_confirmed, occurred_at, last_observed_at, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,(SELECT id FROM conversations WHERE id = $7),(SELECT id FROM messages WHERE id = $8),$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
           ON CONFLICT DO NOTHING`,
          [m.id, LOCAL_USER_ID, m.type, m.kind, m.domain ?? null, m.content, m.source_conversation_id ?? null, m.source_message_id ?? null, m.source, m.confidence, m.importance, m.permanence, m.expires_at ?? null, m.status, m.user_confirmed, m.occurred_at ?? null, m.last_observed_at, m.created_at, m.updated_at],
        );
        if (n(r)) {
          result.memories += 1;
          newMemoryIds.push(m.id);
        }
      }
      for (const m of memories) {
        if (m.superseded_by && newMemoryIds.includes(m.id)) {
          await c.query("UPDATE memories SET superseded_by = $2 WHERE id = $1 AND superseded_by IS NULL AND EXISTS (SELECT 1 FROM memories WHERE id = $2)", [m.id, m.superseded_by]);
        }
      }
      for (const e of memoryEvents) {
        if (!e.memory_id) continue;
        await c.query(
          `INSERT INTO memory_events (id, memory_id, event_type, before, after, reason, created_at)
           SELECT $1,$2,$3,$4::jsonb,$5::jsonb,$6,$7 WHERE EXISTS (SELECT 1 FROM memories WHERE id = $2) ON CONFLICT DO NOTHING`,
          [e.id, e.memory_id, e.event_type, e.before == null ? null : JSON.stringify(e.before), e.after == null ? null : JSON.stringify(e.after), e.reason ?? null, e.created_at],
        );
      }

      // goals
      for (const g of goals) {
        result.goals += n(
          await c.query(
            `INSERT INTO goals (id, user_id, title, description, domain, status, target_date, progress, source, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
            [g.id, LOCAL_USER_ID, g.title, g.description ?? null, g.domain ?? null, g.status, g.target_date?.slice(0, 10) ?? null, g.progress, g.source, g.created_at, g.updated_at],
          ),
        );
      }

      // preferences (settings, advice, prompt overrides) — restore overwrites the same keys; secrets are never imported
      for (const p of prefs) {
        if (isSecretKey(p.key)) {
          warnings.push(`Skipped preference "${p.key}" (looks like a credential).`);
          continue;
        }
        const r = await c.query(
          `INSERT INTO preferences (user_id, key, value) VALUES ($1,$2,$3::jsonb)
           ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
           WHERE preferences.value IS DISTINCT FROM EXCLUDED.value`,
          [LOCAL_USER_ID, p.key, JSON.stringify(stripSecrets(p.value ?? null))],
        );
        result.preferences += n(r);
      }

      // the user's own private documents (public sources are restored from the manifest instead)
      for (const s of sources) {
        const file = restoredPath.get(s.id);
        const r = await c.query(
          `INSERT INTO knowledge_sources (id, title, author, category, source_type, visibility, source_url, license, provenance, publication_year, domain,
                                          authority, reliability_notes, acquisition_status, ingestion_status, local_path, priority, notes, description)
           VALUES ($1,$2,$3,$4,$5,'USER_PRIVATE',$6,$7,$8,$9,$10,$11,$12,$13,'not_ingested',$14,$15,$16,$17) ON CONFLICT DO NOTHING`,
          [s.id, s.title, s.author ?? null, s.category, SOURCE_TYPES.includes(s.source_type) ? s.source_type : "personal_document", s.source_url ?? null, s.license ?? null, s.provenance ?? null, s.publication_year ?? null, s.domain ?? null, s.authority, s.reliability_notes ?? null, file ? "available" : "needs_upload", file ?? null, s.priority, s.notes ?? null, s.description ?? null],
        );
        if (n(r)) {
          newSources += 1;
          if (file) await c.query("INSERT INTO ingestion_jobs (source_id, kind, status, stage) VALUES ($1, 'ingest', 'queued', 'download')", [s.id]);
          else warnings.push(`Private document "${s.title}" had no file in the archive — re-upload it if you use the documents library.`);
        }
      }
    });
  } catch (e) {
    await Promise.all(writtenFiles.map((f) => fs.unlink(f).catch(() => undefined)));
    throw e;
  }

  // ---- context documents: append NEW versions only; history is never destroyed -------------------
  if (contextHistory.length) {
    await ensureContextDocsSafe();
    for (const doc of contextHistory) {
      if (!(CONTEXT_DOC_SLUGS as readonly string[]).includes(doc.slug)) {
        warnings.push(`Skipped unknown context document "${doc.slug}".`);
        continue;
      }
      const slug = doc.slug as ContextDocSlug;
      const local = await queryRows<{ content: string; is_current: boolean }>(
        `SELECT v.content, (v.version = d.current_version) AS is_current FROM life_context_versions v
         JOIN life_context_documents d ON d.id = v.document_id WHERE d.user_id = $1 AND d.domain = $2`,
        [LOCAL_USER_ID, slug],
      );
      // compare ignoring surrounding whitespace: saveContextDoc normalises content (e.g. a trailing newline)
      const known = new Set(local.map((r) => r.content.trim()));
      let current = local.find((r) => r.is_current)?.content ?? "";
      let appended = 0;
      for (const v of [...doc.versions].sort((a, b) => a.version - b.version)) {
        if (known.has(v.content.trim())) continue;
        await saveContextVersion(slug, v.content, { changeSummary: `Imported (was v${v.version})${v.change_summary ? `: ${v.change_summary}` : ""}`, evidence: v.evidence });
        known.add(v.content.trim());
        current = v.content;
        appended += 1;
      }
      const importedCurrent = doc.content ?? [...doc.versions].sort((a, b) => b.version - a.version)[0]?.content;
      if (importedCurrent !== undefined && importedCurrent.trim() !== current.trim()) {
        await saveContextVersion(slug, importedCurrent, { changeSummary: "Imported: restored current version" });
        appended += 1;
      }
      if (appended) result.contextDocs += 1;
    }
  }
  void CONTEXT_DOC_TITLES;

  // ---- re-embed imported personal data (embeddings are not part of exports). Failures are warnings. ----
  try {
    const w = await reindexAfterImport({ memories: newMemoryIds.length > 0 || result.contextDocs > 0 || result.conversations > 0 });
    warnings.push(...w);
  } catch (e) {
    warnings.push(`Embeddings could not be rebuilt yet (${(e as Error).message}). Use Settings → Rebuild embeddings later.`);
  }
  if (newSources) warnings.push(`${newSources} private document(s) queued for re-indexing.`);
  logger().info({ imported: result, warnings: warnings.length }, "import finished");
  return { imported: result, warnings };
}
