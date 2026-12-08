import { randomUUID } from "node:crypto";
import pLimit from "p-limit";
import { cleanText } from "@/server/util/sanitize";
import { z } from "zod";
import {
  CONTEXT_DOC_SLUGS,
  STATEMENT_KINDS,
  type ContextCandidateDTO,
  type ContextDocSlug,
  type ContextEvidenceStatement,
  type StatementKind,
} from "@/shared/types";
import type { CommitCandidatesResponse, InterviewResponse } from "@/shared/api";
import { env, LOCAL_USER_ID } from "@/server/config";
import { ai, resolveUtilityModel } from "@/server/ai";
import { query, queryOne, queryRows } from "@/server/db";
import { AppError } from "@/server/errors";
import { logger } from "@/server/log";
import { loadPrompt } from "@/server/prompts";
import { normalizeText } from "@/server/util/similarity";
import { createMemory, listMemories } from "@/server/memory/store";
import { SLUG_TO_DOMAIN } from "@/server/context/domains";
import { assertSlug, getContextDoc, saveContextDoc } from "@/server/context/docs";

const ItemSchema = z.object({
  category: z.enum(CONTEXT_DOC_SLUGS),
  statement: z.string(),
  kind: z.enum(STATEMENT_KINDS),
  confidence: z.number(),
  permanence: z.enum(["long_term", "medium_term", "temporary"]),
  excerpt: z.string().nullable(),
  uncertainty: z.string().nullable(),
});
const ChunkSchema = z.object({ items: z.array(ItemSchema) });
type Item = z.infer<typeof ItemSchema>;

export const MAX_NARRATIVE_CHARS = 1_500_000;
const CHUNK_CHARS = 5500;
const OVERLAP_CHARS = 400;

/** Paragraph-aware segmentation with a small overlap so statements spanning a boundary are not lost. */
export function segmentNarrative(text: string, chunkChars = CHUNK_CHARS): string[] {
  const clean = text.replace(/\r\n/g, "\n").trim();
  const chunks: string[] = [];
  if (!Number.isInteger(chunkChars) || chunkChars < 1000) throw new Error('Invalid narrative chunk size');
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + chunkChars, clean.length);
    if (end < clean.length) {
      const para = clean.lastIndexOf('\n\n', end);
      const space = clean.lastIndexOf(' ', end);
      const boundary = para > start + chunkChars / 2 ? para : space;
      if (boundary > start + chunkChars / 2) end = boundary;
      if (/[\uD800-\uDBFF]/.test(clean[end - 1])) end--;
    }
    chunks.push(clean.slice(start, end));
    if (end === clean.length) break;
    start = Math.max(start + 1, end - OVERLAP_CHARS);
    // Start overlap at a word boundary; never split a surrogate pair.
    const space = clean.indexOf(' ', start);
    if (space >= start && space < end) start = space + 1;
    if (/[\uDC00-\uDFFF]/.test(clean[start])) start++;
  }
  return chunks;
}

/** Larger model calls retain a connected episode; every character is processed. */
export function extractionChunkChars(): number {
  return env().AI_PROVIDER === 'remote' ? 16000 : CHUNK_CHARS;
}

function sanitize(it: Item): Item {
  const cap = it.kind === "HYPOTHESIS" ? 0.5 : it.kind === "INFERENCE" ? 0.7 : 1;
  return {
    ...it,
    statement: it.statement.trim(),
    confidence: Math.round(Math.max(0, Math.min(cap, Number.isFinite(it.confidence) ? it.confidence : 0.5)) * 100) / 100,
    permanence: it.kind === "TEMPORARY_STATE" ? "temporary" : it.permanence,
    excerpt: it.excerpt ? it.excerpt.slice(0, 2400) : null,
    uncertainty: it.uncertainty?.trim() || null,
  };
}

/** Only exact repeats are discarded. Similar wording can contain a different reason, number or exception. */
export async function dedupeItems(items: Item[]): Promise<Item[]> {
  const kept = new Map<string, Item>();
  for (const item of items) {
    const key = `${item.category}:${item.kind}:${normalizeText(item.statement)}`;
    const previous = kept.get(key);
    if (!previous || item.confidence > previous.confidence) kept.set(key, item);
  }
  return [...kept.values()];
}

interface CandRow {
  id: string;
  batch_id: string;
  category: ContextDocSlug;
  statement: string;
  kind: StatementKind;
  confidence: number;
  permanence: ContextCandidateDTO["permanence"];
  source: string;
  source_excerpt: string | null;
  uncertainty: string | null;
  status: ContextCandidateDTO["status"];
  last_observed: Date;
  committed_at?: Date | null;
  user_confirmed?: boolean;
}
const CAND_COLS = "id, batch_id, category, statement, kind, confidence, permanence, source, source_excerpt, uncertainty, status, last_observed, committed_at, user_confirmed";

const toCandidate = (r: CandRow): ContextCandidateDTO => ({
  id: r.id,
  batchId: r.batch_id,
  category: r.category,
  statement: r.statement,
  kind: r.kind,
  confidence: Math.round(r.confidence * 100) / 100,
  permanence: r.permanence,
  source: r.source,
  sourceExcerpt: r.source_excerpt,
  uncertainty: r.uncertainty,
  status: r.status,
  lastObserved: r.last_observed.toISOString(),
});

/** "Build My Life Context": free-form narrative → reviewable candidate statements (nothing is committed yet). */
export async function extractContextFromNarrative(textIn: string, opts: { source?: string; signal?: AbortSignal } = {}): Promise<InterviewResponse> {
  const text = cleanText(textIn);
  if (text.length > MAX_NARRATIVE_CHARS) throw new AppError("payload_too_large", "That narrative is too long to process in one go. Please split it into parts.");
  const chunks = segmentNarrative(text, extractionChunkChars());
  if (!chunks.length) throw new AppError("validation_failed", "Please write something about yourself first.");
  const batchId = randomUUID();
  await query('INSERT INTO context_narratives (batch_id, user_id, content) VALUES ($1,$2,$3)', [batchId, LOCAL_USER_ID, text]);
  const prompt = await loadPrompt("context-extraction");
  const { model } = resolveUtilityModel();
  const limit = pLimit(4);
  let failures = 0;
  let lastErr: unknown;
  const results = await Promise.all(
    chunks.map((c, i) =>
      limit(async () => {
        try {
          const r = await ai().generateJSON({
            model,
            signal: opts.signal,
            reasoningEffort: "medium",
            purpose: "context-extraction",
            maxOutputTokens: env().AI_PROVIDER === "remote" ? 12000 : undefined,
            instructions: prompt,
            schemaName: "context_extraction",
            schema: ChunkSchema,
            input: `Passage ${i + 1} of ${chunks.length} (passages may overlap slightly; do not worry about duplicates across passages).\n\n<passage>\n${c}\n</passage>`,
          });
          return r.data.items;
        } catch (e) {
          failures++;
          lastErr = e;
          logger().warn({ chunk: i, err: (e as Error).message }, "context extraction chunk failed");
          return [] as Item[];
        }
      }),
    ),
  );
  if (failures === chunks.length) throw lastErr instanceof AppError ? lastErr : new AppError("ai_unavailable", "AI service unavailable. Your local conversations and data are safe.");

  const all = results.flat().filter((i) => i.statement.trim().length > 6).map(sanitize);
  const items = await dedupeItems(all);
  const rows: CandRow[] = [];
  for (const it of items) {
    const r = await queryOne<CandRow>(
      `INSERT INTO context_candidates (user_id, batch_id, category, statement, kind, confidence, permanence, source, source_excerpt, uncertainty)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${CAND_COLS}`,
      [LOCAL_USER_ID, batchId, it.category, it.statement, it.kind, it.confidence, it.permanence, opts.source ?? "interview", it.excerpt, it.uncertainty],
    );
    rows.push(r!);
  }
  const candidates = rows.map(toCandidate);
  const longTerm = candidates.filter((c) => c.kind !== "TEMPORARY_STATE");
  const areas = new Set(longTerm.map((c) => c.category)).size;
  const temp = candidates.length - longTerm.length;
  const contradictions = candidates.filter((c) => c.uncertainty?.toLowerCase().startsWith("contradiction")).length;
  const uncertainties = candidates.filter((c) => c.uncertainty && !c.uncertainty.toLowerCase().startsWith("contradiction")).length;
  const summary =
    `I found ${longTerm.length} piece${longTerm.length === 1 ? "" : "s"} of long-term context across ${areas} area${areas === 1 ? "" : "s"}` +
    (temp ? ` (plus ${temp} temporary state${temp === 1 ? "" : "s"})` : "") +
    "." +
    (failures ? ` ${failures} of ${chunks.length} sections could not be processed — you can re-submit them.` : "");
  return { batchId, candidates, stats: { items: candidates.length, areas, contradictions, uncertainties }, summary };
}

export async function listCandidates(batchId: string): Promise<ContextCandidateDTO[]> {
  const rows = await queryRows<CandRow>(`SELECT ${CAND_COLS} FROM context_candidates WHERE user_id = $1 AND batch_id = $2 ORDER BY category, confidence DESC, created_at`, [LOCAL_USER_ID, batchId]);
  return rows.map(toCandidate);
}

export async function patchCandidate(id: string, patch: { statement?: string; category?: string; status?: "approved" | "rejected" | "pending" }): Promise<ContextCandidateDTO> {
  const sets: string[] = [];
  const params: unknown[] = [id, LOCAL_USER_ID];
  const add = (c: string, v: unknown) => {
    params.push(v);
    sets.push(`${c} = $${params.length}`);
  };
  if (patch.statement !== undefined) {
    const statement = cleanText(patch.statement).trim();
    if (!statement) throw new AppError("validation_failed", "Statement cannot be empty.");
    add("statement", statement);
  }
  if (patch.category !== undefined) add("category", assertSlug(patch.category));
  if (patch.status) add("status", patch.status);
  // One assignment only (a second one is a Postgres error). An explicit status decides; a bare edit confirms the item.
  if (patch.status) sets.push(patch.status === "approved" ? "user_confirmed = true" : "user_confirmed = false");
  else if (patch.statement !== undefined) sets.push("user_confirmed = true");
  if (!sets.length) throw new AppError("bad_request", "Nothing to update.");
  const r = await queryOne<CandRow>(`UPDATE context_candidates SET ${sets.join(", ")} WHERE id = $1 AND user_id = $2 RETURNING ${CAND_COLS}`, params);
  if (!r) throw new AppError("not_found", "Candidate not found.");
  return toCandidate(r);
}

// ---------------------------------------------------------------- commit
const KIND_HEADING: Record<StatementKind, string> = {
  FACT: "Facts",
  PREFERENCE: "Preferences",
  GOAL: "Goals",
  BELIEF: "Beliefs",
  INFERENCE: "Inferences (unconfirmed)",
  HYPOTHESIS: "Hypotheses (unconfirmed)",
  TEMPORARY_STATE: "Current state (temporary)",
};
const KIND_IMPORTANCE: Record<StatementKind, number> = { FACT: 0.6, PREFERENCE: 0.6, GOAL: 0.75, BELIEF: 0.55, INFERENCE: 0.45, HYPOTHESIS: 0.35, TEMPORARY_STATE: 0.5 };

/** Insert bullets at the end of `## heading` (created if missing). Never removes existing text. */
export function addBullets(md: string, heading: string, bullets: string[]): string {
  if (!bullets.length) return md;
  const lines = md.replace(/\s+$/, "").split("\n");
  const idx = lines.findIndex((l) => new RegExp(`^##\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i").test(l));
  const bl = bullets.map((b) => `- ${b}`);
  if (idx === -1) return `${lines.join("\n")}\n\n## ${heading}\n${bl.join("\n")}\n`;
  let end = lines.length;
  for (let i = idx + 1; i < lines.length; i++) if (/^#{1,2}\s/.test(lines[i]) || lines[i].startsWith("<!-- pw:")) { end = i; break; }
  let insertAt = end;
  while (insertAt > idx + 1 && lines[insertAt - 1].trim() === "") insertAt--;
  lines.splice(insertAt, 0, ...bl);
  return lines.join("\n") + "\n";
}

export async function commitCandidates(batchId: string): Promise<CommitCandidatesResponse> {
  const rows = await queryRows<CandRow>(
    `SELECT ${CAND_COLS} FROM context_candidates WHERE user_id = $1 AND batch_id = $2 AND status = 'approved' AND committed_at IS NULL ORDER BY category, confidence DESC`,
    [LOCAL_USER_ID, batchId],
  );
  if (!rows.length) return { committed: 0, docs: [], memories: 0 };
  const bySlug = new Map<ContextDocSlug, CandRow[]>();
  for (const r of rows) bySlug.set(r.category, [...(bySlug.get(r.category) ?? []), r]);

  const docs: CommitCandidatesResponse["docs"] = [];
  for (const [slug, cands] of bySlug) {
    const doc = await getContextDoc(slug);
    const existingNorm = normalizeText(doc.content);
    let content = doc.content;
    const evidence: ContextEvidenceStatement[] = [];
    const byKind = new Map<StatementKind, string[]>();
    let added = 0;
    for (const c of cands) {
      evidence.push({ statement: c.statement, kind: c.kind, confidence: c.confidence, permanence: c.permanence, source: c.source, sourceRef: batchId, userConfirmed: true, lastObserved: new Date().toISOString() });
      if (existingNorm.includes(normalizeText(c.statement))) continue; // already in the doc — don't duplicate
      const note = c.uncertainty ? ` — _note: ${c.uncertainty.replace(/\s+/g, " ").slice(0, 200)}_` : "";
      byKind.set(c.kind, [...(byKind.get(c.kind) ?? []), `${c.statement}${note}`]);
      added++;
    }
    for (const [kind, bullets] of byKind) content = addBullets(content, KIND_HEADING[kind], bullets);
    const saved = await saveContextDoc(slug, content, { source: "extraction", changeSummary: `Added ${added} approved statement${added === 1 ? "" : "s"} from your interview`, evidence });
    docs.push({ slug, version: saved.version });
  }

  // semantic memories for every approved candidate (skip exact duplicates of active memories)
  const existing = new Set((await listMemories({ status: "active", limit: 1000 })).map((m) => normalizeText(m.content)));
  let memories = 0;
  for (const r of rows) {
    if (existing.has(normalizeText(r.statement))) continue;
    await createMemory({
      content: r.statement,
      type: "semantic",
      kind: r.kind,
      domain: SLUG_TO_DOMAIN[r.category] ?? r.category,
      permanence: r.permanence,
      confidence: r.confidence,
      importance: KIND_IMPORTANCE[r.kind],
      expiresAt: r.permanence === "temporary" ? new Date(Date.now() + 30 * 864e5).toISOString() : null,
      source: "interview",
      status: "active",
      userConfirmed: true,
      reason: `Approved from interview batch ${batchId}`,
    });
    existing.add(normalizeText(r.statement));
    memories++;
  }
  await query("UPDATE context_candidates SET committed_at = now() WHERE id = ANY($1::uuid[])", [rows.map((r) => r.id)]);
  return { committed: rows.length, docs, memories };
}
