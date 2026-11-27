import fs from "node:fs/promises";
import path from "node:path";
import { diffLines, diffWords } from "diff";
import { CONTEXT_DOC_SLUGS, CONTEXT_DOC_TITLES, type ContextDocDTO, type ContextDocSlug, type ContextEvidenceStatement, type ContextVersionDTO } from "@/shared/types";
import { LOCAL_USER_ID, dataPaths } from "@/server/config";
import { query, queryOne, queryRows, tx } from "@/server/db";
import { AppError } from "@/server/errors";
import { logger } from "@/server/log";
import { deleteEmbeddings, embedAndStore } from "@/server/ai";
import { sha256 } from "@/server/util/hash";
import { cleanText } from "@/server/util/sanitize";
import { isTemplateOnly, normalizeContent, splitSections, templateFor } from "@/server/context/templates";

export type VersionSource = ContextVersionDTO["source"];

interface DocRow {
  id: string;
  domain: string;
  title: string;
  content: string;
  current_version: number;
  updated_at: Date;
  conf: number | null;
  ev_count: string;
  from_conv: boolean;
}

export function assertSlug(slug: string): ContextDocSlug {
  if (!(CONTEXT_DOC_SLUGS as readonly string[]).includes(slug)) throw new AppError("not_found", `Unknown context document "${slug}".`);
  return slug as ContextDocSlug;
}

function filePath(slug: ContextDocSlug): string {
  return path.join(dataPaths().context, `${slug}.md`);
}

async function writeFileAtomic(slug: ContextDocSlug, content: string): Promise<void> {
  const dir = dataPaths().context;
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${slug}.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tmp, content, "utf8");
  await fs.rename(tmp, filePath(slug));
}

async function readFileSafe(slug: ContextDocSlug): Promise<string | null> {
  try {
    return await fs.readFile(filePath(slug), "utf8");
  } catch {
    return null;
  }
}

const DOC_SELECT = `
  SELECT d.id, d.domain, d.title, d.content, d.current_version, d.updated_at,
    (SELECT avg((e->>'confidence')::float) FROM life_context_versions v, jsonb_array_elements(v.evidence) e WHERE v.document_id = d.id) AS conf,
    (SELECT count(*) FROM life_context_versions v, jsonb_array_elements(v.evidence) e WHERE v.document_id = d.id) AS ev_count,
    EXISTS (SELECT 1 FROM life_context_versions v, jsonb_array_elements(v.evidence) e WHERE v.document_id = d.id AND e->>'source' = 'conversation') AS from_conv
  FROM life_context_documents d WHERE d.user_id = $1`;

function toDoc(r: DocRow): ContextDocDTO {
  return {
    slug: r.domain as ContextDocSlug,
    title: r.title,
    content: r.content,
    version: r.current_version,
    updatedAt: r.updated_at.toISOString(),
    confidence: r.conf === null ? null : Math.round(r.conf * 100) / 100,
    evidenceCount: Number(r.ev_count),
    generatedFromConversations: r.from_conv,
  };
}

// ---------------------------------------------------------------- section index (retrieval unit)
/**
 * Rebuild the section rows + embeddings of a document. The replacement of the rows is atomic and happens under the
 * document's row lock, and only if `content` is still the current text — so concurrent saves can never leave duplicate
 * or stale sections (a newer save indexes itself). Embedding failure degrades to lexical-only retrieval.
 */
export async function indexDocSections(docId: string, slug: ContextDocSlug, content: string): Promise<void> {
  const sections = splitSections(content, CONTEXT_DOC_TITLES[slug]);
  const ids = await tx(async (c) => {
    const cur = await c.query<{ content: string }>("SELECT content FROM life_context_documents WHERE id = $1 FOR UPDATE", [docId]);
    if (!cur.rows[0] || normalizeContent(cur.rows[0].content) !== normalizeContent(content)) return null; // superseded by a newer save
    const old = await c.query<{ id: string }>("SELECT id FROM context_sections WHERE document_id = $1", [docId]);
    if (old.rows.length) await c.query("DELETE FROM embeddings WHERE owner_type = 'context_document' AND owner_id = ANY($1::uuid[])", [old.rows.map((o) => o.id)]);
    await c.query("DELETE FROM context_sections WHERE document_id = $1", [docId]);
    const out: string[] = [];
    for (const s of sections) {
      const r = await c.query<{ id: string }>("INSERT INTO context_sections (document_id, slug, position, heading, content) VALUES ($1,$2,$3,$4,$5) RETURNING id", [docId, slug, s.position, s.heading, s.content]);
      out.push(r.rows[0].id);
    }
    return out;
  });
  if (!ids || !ids.length) return;
  try {
    await embedAndStore(sections.map((s, i) => ({ ownerType: "context_document" as const, ownerId: ids[i], text: `${CONTEXT_DOC_TITLES[slug]} — ${s.heading ?? ""}\n${s.content}` })));
  } catch (e) {
    logger().warn({ slug, err: (e as Error).message }, "context section embedding failed; lexical retrieval only until reindex");
  }
  // If a newer save replaced these sections while we were embedding, drop the vectors we just wrote for rows that vanished.
  await query("DELETE FROM embeddings e WHERE e.owner_type = 'context_document' AND e.owner_id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM context_sections c WHERE c.id = e.owner_id)", [ids]);
}

// ---------------------------------------------------------------- ensure / sync
let lastEnsure = 0;
let ensuring: Promise<void> | null = null;

/** Idempotent: creates templates + DB v1, and imports on-disk edits as new 'manual' versions. */
export function ensureContextDocs(force = false): Promise<void> {
  if (ensuring) return ensuring;
  if (!force && Date.now() - lastEnsure < 1500) return Promise.resolve();
  ensuring = (async () => {
    try {
      for (const slug of CONTEXT_DOC_SLUGS) await syncOne(slug);
    } finally {
      lastEnsure = Date.now();
      ensuring = null;
    }
  })();
  return ensuring;
}

async function syncOne(slug: ContextDocSlug): Promise<void> {
  const file = await readFileSafe(slug);
  const row = await queryOne<{ id: string; content: string }>("SELECT id, content FROM life_context_documents WHERE user_id = $1 AND domain = $2", [LOCAL_USER_ID, slug]);
  if (!row) {
    const content = normalizeContent(file ?? templateFor(slug));
    const created = await tx(async (c) => {
      const ins = await c.query<{ id: string }>(
        `INSERT INTO life_context_documents (user_id, domain, title, content, current_version) VALUES ($1,$2,$3,$4,1)
         ON CONFLICT (user_id, domain) DO NOTHING RETURNING id`,
        [LOCAL_USER_ID, slug, CONTEXT_DOC_TITLES[slug], content],
      );
      if (!ins.rows[0]) return null;
      await c.query(`INSERT INTO life_context_versions (document_id, version, content, change_summary, source) VALUES ($1,1,$2,$3,'seed')`, [
        ins.rows[0].id,
        content,
        file ? "Imported existing file" : "Initial template",
      ]);
      return ins.rows[0].id;
    });
    if (file === null) await writeFileAtomic(slug, content);
    if (created) await indexDocSections(created, slug, content);
    return;
  }
  if (file === null) {
    await writeFileAtomic(slug, row.content);
    return;
  }
  if (sha256(normalizeContent(file)) !== sha256(normalizeContent(row.content))) {
    await saveContextDoc(slug, file, { source: "manual", changeSummary: "Edited on disk", writeFile: false });
  }
}

// ---------------------------------------------------------------- read
export async function listContextDocs(): Promise<ContextDocDTO[]> {
  await ensureContextDocs();
  const rows = await queryRows<DocRow>(DOC_SELECT, [LOCAL_USER_ID]);
  const order = new Map(CONTEXT_DOC_SLUGS.map((s, i) => [s as string, i]));
  return rows.map(toDoc).sort((a, b) => (order.get(a.slug) ?? 99) - (order.get(b.slug) ?? 99));
}

export async function getContextDoc(slugIn: string): Promise<ContextDocDTO> {
  await ensureContextDocs();
  return readDoc(slugIn);
}

/** Read without the disk sync (used inside ensure/save, which must not await their own sync). */
async function readDoc(slugIn: string): Promise<ContextDocDTO> {
  const slug = assertSlug(slugIn);
  const row = await queryOne<DocRow>(`${DOC_SELECT} AND d.domain = $2`, [LOCAL_USER_ID, slug]);
  if (!row) throw new AppError("not_found", "Context document not found.");
  return toDoc(row);
}

export async function getContextDocId(slug: ContextDocSlug): Promise<string> {
  const r = await queryOne<{ id: string }>("SELECT id FROM life_context_documents WHERE user_id = $1 AND domain = $2", [LOCAL_USER_ID, slug]);
  if (!r) throw new AppError("not_found", "Context document not found.");
  return r.id;
}

// ---------------------------------------------------------------- write (always a NEW version)
export interface SaveOptions {
  source: VersionSource;
  changeSummary?: string;
  evidence?: ContextEvidenceStatement[];
  /** false when the content came from the file itself. */
  writeFile?: boolean;
}

export async function saveContextDoc(slugIn: string, contentIn: string, opts: SaveOptions): Promise<ContextDocDTO> {
  const slug = assertSlug(slugIn);
  if (contentIn.length > 500_000) throw new AppError("payload_too_large", "Context document is too large.");
  if (opts.writeFile !== false) await ensureContextDocs();
  const content = normalizeContent(cleanText(contentIn));
  const changed = await tx(async (c) => {
    const cur = await c.query<{ id: string; content: string; current_version: number }>(
      "SELECT id, content, current_version FROM life_context_documents WHERE user_id = $1 AND domain = $2 FOR UPDATE",
      [LOCAL_USER_ID, slug],
    );
    let row = cur.rows[0];
    if (!row) {
      const ins = await c.query<{ id: string }>(
        `INSERT INTO life_context_documents (user_id, domain, title, content, current_version) VALUES ($1,$2,$3,'',0)
         ON CONFLICT (user_id, domain) DO NOTHING RETURNING id`,
        [LOCAL_USER_ID, slug, CONTEXT_DOC_TITLES[slug]],
      );
      if (ins.rows[0]) row = { id: ins.rows[0].id, content: "", current_version: 0 };
      else {
        // a concurrent save created it first: lock and use that row
        const again = await c.query<{ id: string; content: string; current_version: number }>(
          "SELECT id, content, current_version FROM life_context_documents WHERE user_id = $1 AND domain = $2 FOR UPDATE",
          [LOCAL_USER_ID, slug],
        );
        row = again.rows[0];
      }
    }
    if (row.current_version > 0 && normalizeContent(row.content) === content) return { id: row.id, changed: false };
    const next = row.current_version + 1;
    await c.query("INSERT INTO life_context_versions (document_id, version, content, change_summary, source, evidence) VALUES ($1,$2,$3,$4,$5,$6::jsonb)", [
      row.id,
      next,
      content,
      opts.changeSummary ?? null,
      opts.source,
      JSON.stringify(opts.evidence ?? []),
    ]);
    await c.query("UPDATE life_context_documents SET content = $2, current_version = $3, updated_at = now() WHERE id = $1", [row.id, content, next]);
    return { id: row.id, changed: true };
  });
  if (changed.changed) {
    if (opts.writeFile !== false) await writeFileAtomic(slug, content);
    await indexDocSections(changed.id, slug, content);
  }
  return readDoc(slug);
}

// ---------------------------------------------------------------- versions
function toVersion(r: { version: number; source: VersionSource; change_summary: string | null; created_at: Date; evidence: ContextEvidenceStatement[] }): ContextVersionDTO {
  return { version: r.version, source: r.source, changeSummary: r.change_summary, createdAt: r.created_at.toISOString(), evidence: r.evidence ?? [] };
}

export async function listContextVersions(slugIn: string): Promise<ContextVersionDTO[]> {
  const slug = assertSlug(slugIn);
  await ensureContextDocs();
  const rows = await queryRows<{ version: number; source: VersionSource; change_summary: string | null; created_at: Date; evidence: ContextEvidenceStatement[] }>(
    `SELECT v.version, v.source, v.change_summary, v.created_at, v.evidence FROM life_context_versions v
     JOIN life_context_documents d ON d.id = v.document_id WHERE d.user_id = $1 AND d.domain = $2 ORDER BY v.version DESC`,
    [LOCAL_USER_ID, slug],
  );
  return rows.map(toVersion);
}

export async function getContextVersion(slugIn: string, version: number): Promise<ContextVersionDTO & { content: string }> {
  const slug = assertSlug(slugIn);
  const r = await queryOne<{ version: number; source: VersionSource; change_summary: string | null; created_at: Date; evidence: ContextEvidenceStatement[]; content: string }>(
    `SELECT v.version, v.source, v.change_summary, v.created_at, v.evidence, v.content FROM life_context_versions v
     JOIN life_context_documents d ON d.id = v.document_id WHERE d.user_id = $1 AND d.domain = $2 AND v.version = $3`,
    [LOCAL_USER_ID, slug, version],
  );
  if (!r) throw new AppError("not_found", "Version not found.");
  return { ...toVersion(r), content: r.content };
}

export async function restoreContextVersion(slugIn: string, version: number): Promise<ContextDocDTO> {
  const old = await getContextVersion(slugIn, version);
  return saveContextDoc(slugIn, old.content, { source: "restore", changeSummary: `Restored version ${version}`, evidence: old.evidence });
}

export async function diffContextVersions(slugIn: string, from: number, to: number) {
  const a = await getContextVersion(slugIn, from);
  const b = await getContextVersion(slugIn, to);
  const big = a.content.length + b.content.length > 40_000;
  const parts = (big ? diffLines(a.content, b.content) : diffWords(a.content, b.content)).map((p) => ({ added: p.added || undefined, removed: p.removed || undefined, value: p.value }));
  return { from, to, parts };
}

/** Non-empty (user-filled) docs, used by retrieval, profile and regeneration. */
export async function listFilledDocs(): Promise<ContextDocDTO[]> {
  return (await listContextDocs()).filter((d) => !isTemplateOnly(d.content));
}

/** Re-embed every context document's sections. Returns number of sections indexed. */
export async function reindexContext(): Promise<number> {
  await ensureContextDocs(true);
  let n = 0;
  for (const d of await listContextDocs()) {
    const id = await getContextDocId(d.slug);
    await indexDocSections(id, d.slug, d.content);
    n += splitSections(d.content, d.title).length;
  }
  return n;
}
