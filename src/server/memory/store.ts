import type { PoolClient } from "pg";
import type { MemoryDTO, MemoryStatus, MemoryType, Permanence, StatementKind } from "@/shared/types";
import { LOCAL_USER_ID } from "@/server/config";
import { query, queryOne, queryRows, tx } from "@/server/db";
import { AppError } from "@/server/errors";
import { logger } from "@/server/log";
import { deleteEmbeddings, embedAndStore } from "@/server/ai";
import { cleanText } from "@/server/util/sanitize";
import { findLiveDuplicates } from "@/server/memory/dedupe";

export interface MemoryRow {
  id: string;
  type: MemoryType;
  kind: StatementKind;
  domain: string | null;
  content: string;
  source_conversation_id: string | null;
  confidence: number;
  importance: number;
  permanence: Permanence;
  expires_at: Date | null;
  status: MemoryStatus;
  user_confirmed: boolean;
  superseded_by: string | null;
  occurred_at: Date | null;
  last_observed_at: Date;
  created_at: Date;
  updated_at: Date;
}

export function toMemoryDTO(r: MemoryRow): MemoryDTO {
  return {
    id: r.id,
    type: r.type,
    kind: r.kind,
    domain: r.domain,
    content: r.content,
    confidence: Math.round(r.confidence * 100) / 100,
    importance: Math.round(r.importance * 100) / 100,
    permanence: r.permanence,
    status: r.status,
    userConfirmed: r.user_confirmed,
    supersededBy: r.superseded_by,
    sourceConversationId: r.source_conversation_id,
    expiresAt: r.expires_at?.toISOString() ?? null,
    occurredAt: r.occurred_at?.toISOString() ?? null,
    lastObservedAt: r.last_observed_at.toISOString(),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

const COLS = `id, type, kind, domain, content, source_conversation_id, confidence, importance, permanence, expires_at, status,
  user_confirmed, superseded_by, occurred_at, last_observed_at, created_at, updated_at`;

export type MemoryEventType = "created" | "edited" | "confirmed" | "rejected" | "disabled" | "enabled" | "superseded" | "deleted" | "auto_saved" | "expired" | "reinforced";

export async function logMemoryEvent(memoryId: string | null, eventType: MemoryEventType, before: unknown, after: unknown, reason?: string, client?: PoolClient): Promise<void> {
  const sql = "INSERT INTO memory_events (memory_id, event_type, before, after, reason) VALUES ($1,$2,$3::jsonb,$4::jsonb,$5)";
  const params = [memoryId, eventType, before === undefined ? null : JSON.stringify(before), after === undefined ? null : JSON.stringify(after), reason ?? null];
  if (client) await client.query(sql, params);
  else await query(sql, params);
}

async function embedMemory(id: string, content: string): Promise<void> {
  try {
    await embedAndStore([{ ownerType: "memory", ownerId: id, text: content }]);
  } catch (e) {
    logger().warn({ memoryId: id, err: (e as Error).message }, "memory embedding failed; retry via memory:reindex");
  }
}

export interface CreateMemoryInput {
  content: string;
  type?: MemoryType;
  kind?: StatementKind;
  domain?: string | null;
  permanence?: Permanence;
  importance?: number;
  confidence?: number;
  occurredAt?: string | null;
  expiresAt?: string | null;
  // internal / extraction
  source?: string;
  status?: MemoryStatus;
  userConfirmed?: boolean;
  sourceConversationId?: string | null;
  sourceMessageId?: string | null;
  eventType?: MemoryEventType;
  reason?: string;
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

export interface CreateMemoryResult {
  memory: MemoryDTO;
  /** true when an existing memory stated the same fact: it was reinforced and NO new row was created. */
  reinforced: boolean;
}

/**
 * Bumps a memory that was stated again: last_observed_at, importance and confidence go up a little (capped at 1),
 * an audit event is logged, and a candidate that the user now states plainly is promoted to active.
 */
export async function reinforceMemory(id: string, opts: { importance?: number; confidence?: number; promote?: boolean; reason?: string; sourceConversationId?: string | null } = {}): Promise<MemoryDTO> {
  const after = await tx(async (c) => {
    const cur = await c.query<MemoryRow>(`SELECT ${COLS} FROM memories WHERE id = $1 FOR UPDATE`, [id]);
    const before = cur.rows[0];
    if (!before) throw new AppError("not_found", "Memory not found.");
    if (before.status === "superseded" || before.status === "rejected") return before; // nothing to reinforce
    const importance = clamp01(Math.max(before.importance, opts.importance ?? 0) + 0.05);
    const confidence = clamp01(Math.max(before.confidence, opts.confidence ?? 0) + 0.03);
    const promote = opts.promote === true && before.status === "candidate";
    const r = await c.query<MemoryRow>(
      `UPDATE memories SET last_observed_at = now(), importance = $2, confidence = $3, updated_at = now(),
         status = CASE WHEN $4 THEN 'active' ELSE status END, user_confirmed = user_confirmed OR $4
       WHERE id = $1 RETURNING ${COLS}`,
      [id, importance, confidence, promote],
    );
    await logMemoryEvent(id, "reinforced", toMemoryDTO(before), toMemoryDTO(r.rows[0]), opts.reason ?? "stated again", c);
    return r.rows[0];
  });
  if (after.status === "active") await embedMemory(id, after.content);
  return toMemoryDTO(after);
}

export async function createMemory(input: CreateMemoryInput): Promise<MemoryDTO> {
  return (await createMemoryDetailed(input)).memory;
}

export async function createMemoryDetailed(input: CreateMemoryInput): Promise<CreateMemoryResult> {
  const content = cleanText(input.content).trim();
  if (!content) throw new AppError("validation_failed", "Memory content cannot be empty.");
  if (content.length > 4000) throw new AppError("payload_too_large", "A memory can be at most 4000 characters. Split it into several memories.");
  const userCreated = input.source === undefined || input.source === "manual";
  const wantsLive = (input.status ?? "active") === "active" || input.status === "candidate";
  if (wantsLive) {
    // Same fact stated again (exact, or near-duplicate: same type/domain, same names/numbers, embedding ≥ 0.93) ⇒ reinforce.
    const dups = await findLiveDuplicates({ content, type: input.type ?? "semantic", domain: input.domain ?? null });
    if (dups.length) {
      const best = [...dups].sort((a, b) => Number(b.status === "active") - Number(a.status === "active") || b.confidence - a.confidence)[0];
      const memory = await reinforceMemory(best.id, {
        importance: input.importance,
        confidence: input.confidence,
        promote: (input.status ?? "active") === "active" && (input.userConfirmed ?? true),
        reason: input.reason ?? "stated again",
      });
      return { memory, reinforced: true };
    }
  }
  const row = await tx(async (c) => {
    if (wantsLive) {
      // Idempotent create: an identical live memory (race, double-click, retried request) is returned, not duplicated.
      const dup = await c.query<MemoryRow>(`SELECT ${COLS} FROM memories WHERE user_id = $1 AND status IN ('active','candidate') AND md5(lower(btrim(content))) = md5(lower(btrim($2))) LIMIT 1`, [LOCAL_USER_ID, content]);
      if (dup.rows[0]) return { ...dup.rows[0], __existing: true } as MemoryRow & { __existing?: boolean };
    }
    const r = await c.query<MemoryRow>(
      `INSERT INTO memories (user_id, type, kind, domain, content, source_conversation_id, source_message_id, source, confidence, importance, permanence,
         expires_at, status, user_confirmed, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING ${COLS}`,
      [
        LOCAL_USER_ID,
        input.type ?? "semantic",
        input.kind ?? "FACT",
        input.domain ?? null,
        content,
        input.sourceConversationId ?? null,
        input.sourceMessageId ?? null,
        input.source ?? "manual",
        clamp01(input.confidence ?? (userCreated ? 0.95 : 0.7)),
        clamp01(input.importance ?? 0.5),
        input.permanence ?? "long_term",
        input.expiresAt ?? null,
        input.status ?? "active",
        input.userConfirmed ?? userCreated,
        input.occurredAt ?? null,
      ],
    );
    await logMemoryEvent(r.rows[0].id, input.eventType ?? "created", null, { content, status: r.rows[0].status }, input.reason, c);
    return r.rows[0];
  }).catch(async (e) => {
    // Lost a race against an identical concurrent create (unique index memories_unique_live_content): return the winner.
    if ((e as { code?: string })?.code === "23505" && wantsLive) {
      const existing = await queryOne<MemoryRow>(`SELECT ${COLS} FROM memories WHERE user_id = $1 AND status IN ('active','candidate') AND md5(lower(btrim(content))) = md5(lower(btrim($2))) LIMIT 1`, [LOCAL_USER_ID, content]);
      if (existing) return { ...existing, __existing: true } as MemoryRow & { __existing?: boolean };
    }
    throw e;
  });
  if ((row as { __existing?: boolean }).__existing) return { memory: toMemoryDTO(row), reinforced: true };
  if (row.status !== "rejected") await embedMemory(row.id, content);
  return { memory: toMemoryDTO(row), reinforced: false };
}

export interface ListMemoriesFilters {
  status?: MemoryStatus | "all" | "default";
  type?: MemoryType;
  q?: string;
  domain?: string;
  limit?: number;
}

export async function listMemories(f: ListMemoriesFilters = {}): Promise<MemoryDTO[]> {
  const where = ["user_id = $1"];
  const params: unknown[] = [LOCAL_USER_ID];
  const status = f.status ?? "default";
  if (status === "default") where.push("status IN ('active','candidate')");
  else if (status !== "all") {
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  if (f.type) {
    params.push(f.type);
    where.push(`type = $${params.length}`);
  }
  if (f.domain) {
    params.push(f.domain);
    where.push(`domain = $${params.length}`);
  }
  if (f.q?.trim()) {
    params.push(`%${f.q.trim().replace(/[%_\\]/g, "\\$&")}%`);
    where.push(`content ILIKE $${params.length}`);
  }
  params.push(Math.min(f.limit ?? 200, 1000));
  const rows = await queryRows<MemoryRow>(`SELECT ${COLS} FROM memories WHERE ${where.join(" AND ")} ORDER BY importance DESC, created_at DESC LIMIT $${params.length}`, params);
  return rows.map(toMemoryDTO);
}

export async function getMemoryRow(id: string): Promise<MemoryRow> {
  const r = await queryOne<MemoryRow>(`SELECT ${COLS} FROM memories WHERE id = $1 AND user_id = $2`, [id, LOCAL_USER_ID]);
  if (!r) throw new AppError("not_found", "Memory not found.");
  return r;
}
export async function getMemory(id: string): Promise<MemoryDTO> {
  return toMemoryDTO(await getMemoryRow(id));
}

export interface UpdateMemoryInput {
  content?: string;
  kind?: StatementKind;
  domain?: string | null;
  permanence?: Permanence;
  importance?: number;
  confidence?: number;
  occurredAt?: string | null;
  expiresAt?: string | null;
  status?: Extract<MemoryStatus, "active" | "disabled">;
}

export async function updateMemory(id: string, patch: UpdateMemoryInput): Promise<MemoryDTO> {
  const before = await getMemoryRow(id);
  if (before.status === "superseded" && (patch.status || patch.content !== undefined)) throw new AppError("conflict", "A superseded memory cannot be edited; edit its replacement instead.");
  const sets: string[] = [];
  const params: unknown[] = [id];
  const add = (col: string, v: unknown) => {
    params.push(v);
    sets.push(`${col} = $${params.length}`);
  };
  if (patch.content !== undefined) {
    const cleaned = cleanText(patch.content).trim();
    if (!cleaned) throw new AppError("validation_failed", "Memory content cannot be empty.");
    if (cleaned.length > 4000) throw new AppError("payload_too_large", "A memory can be at most 4000 characters.");
    add("content", cleaned);
  }
  if (patch.kind) add("kind", patch.kind);
  if (patch.domain !== undefined) add("domain", patch.domain);
  if (patch.permanence) add("permanence", patch.permanence);
  if (patch.importance !== undefined) add("importance", clamp01(patch.importance));
  if (patch.confidence !== undefined) add("confidence", clamp01(patch.confidence));
  if (patch.occurredAt !== undefined) add("occurred_at", patch.occurredAt);
  if (patch.expiresAt !== undefined) add("expires_at", patch.expiresAt);
  if (patch.status) add("status", patch.status);
  if (patch.content !== undefined) sets.push("user_confirmed = true");
  if (!sets.length) return toMemoryDTO(before);
  sets.push("updated_at = now()");
  const after = await tx(async (c) => {
    const r = await c.query<MemoryRow>(`UPDATE memories SET ${sets.join(", ")} WHERE id = $1 RETURNING ${COLS}`, params);
    const a = r.rows[0];
    const type: MemoryEventType = patch.status && patch.status !== before.status && patch.content === undefined ? (patch.status === "disabled" ? "disabled" : "enabled") : "edited";
    await logMemoryEvent(id, type, toMemoryDTO(before), toMemoryDTO(a), undefined, c);
    return a;
  });
  if (patch.content !== undefined) await embedMemory(id, after.content);
  return toMemoryDTO(after);
}

export async function setMemoryStatus(id: string, status: "active" | "disabled"): Promise<MemoryDTO> {
  return updateMemory(id, { status });
}

export async function confirmMemory(id: string): Promise<MemoryDTO> {
  const before = await getMemoryRow(id);
  if (before.status === "superseded") throw new AppError("conflict", "A superseded memory cannot be confirmed.");
  const after = await tx(async (c) => {
    const r = await c.query<MemoryRow>(`UPDATE memories SET status = 'active', user_confirmed = true, confidence = GREATEST(confidence, 0.9), updated_at = now() WHERE id = $1 RETURNING ${COLS}`, [id]);
    await logMemoryEvent(id, "confirmed", toMemoryDTO(before), toMemoryDTO(r.rows[0]), undefined, c);
    return r.rows[0];
  });
  await embedMemory(id, after.content);
  return toMemoryDTO(after);
}

export async function rejectMemory(id: string): Promise<MemoryDTO> {
  const before = await getMemoryRow(id);
  const after = await tx(async (c) => {
    const r = await c.query<MemoryRow>(`UPDATE memories SET status = 'rejected', updated_at = now() WHERE id = $1 RETURNING ${COLS}`, [id]);
    await logMemoryEvent(id, "rejected", toMemoryDTO(before), toMemoryDTO(r.rows[0]), undefined, c);
    return r.rows[0];
  });
  await deleteEmbeddings("memory", [id]);
  return toMemoryDTO(after);
}

export async function deleteMemory(id: string): Promise<void> {
  const before = await getMemoryRow(id);
  await deleteEmbeddings("memory", [id]);
  await tx(async (c) => {
    // superseded_by / audit rows reference this memory; keep a tombstone event without FK.
    await logMemoryEvent(null, "deleted", toMemoryDTO(before), null, `memory ${id} deleted by user`, c);
    await c.query("DELETE FROM memories WHERE id = $1", [id]);
  });
}

/** Replace an old memory by a corrected one. The old row is kept (status 'superseded', superseded_by → new). */
export async function supersedeMemory(id: string, newContent: string, opts: { reason?: string; source?: string; userConfirmed?: boolean; sourceConversationId?: string | null; sourceMessageId?: string | null; confidence?: number; overrides?: { kind?: StatementKind; domain?: string | null; importance?: number; permanence?: Permanence; expiresAt?: string | null }; /** also retire every other live memory that states the same old fact (default true) */ includeDuplicates?: boolean; /** extra memory ids to retire together with `id` (already known to state the same old fact) */ alsoIds?: string[] } = {}): Promise<{ old: MemoryDTO; new: MemoryDTO; alsoSuperseded: MemoryDTO[] }> {
  const content = cleanText(newContent).trim();
  if (!content) throw new AppError("validation_failed", "Memory content cannot be empty.");
  if (content.length > 4000) throw new AppError("payload_too_large", "A memory can be at most 4000 characters.");
  const old = await getMemoryRow(id);
  if (old.status === "superseded") throw new AppError("conflict", "This memory has already been superseded.");
  // The same old fact may be stored more than once (stated twice, or created before duplicates were merged): a correction
  // must retire ALL of them, otherwise the stale fact stays active next to its replacement.
  const dupIds = new Set<string>(opts.alsoIds ?? []);
  if (opts.includeDuplicates !== false) {
    for (const d of await findLiveDuplicates({ content: old.content, type: old.type, domain: old.domain, excludeId: id, mode: "correction" })) dupIds.add(d.id);
  }
  dupIds.delete(id);
  // The corrected fact may ALREADY be stored (e.g. the chat model's save_memory proposed it a moment ago, or the user said it
  // before). Then that row becomes the replacement — inserting a second one would collide with the live-content unique index
  // and (worse) leave the old fact active when the caller fell back to "just save it as new".
  const reuseCandidate = (await findLiveDuplicates({ content, type: old.type, domain: opts.overrides?.domain !== undefined ? opts.overrides.domain : old.domain })).find((d) => d.id !== id && !dupIds.has(d.id));
  const res = await tx(async (c) => {
    // Lock the whole group in id order (no deadlocks) and re-check under the lock: two concurrent corrections of the
    // same memory must not both succeed.
    const group = [id, ...dupIds, ...(reuseCandidate ? [reuseCandidate.id] : [])].sort();
    const locked = await c.query<{ id: string; status: string }>("SELECT id, status FROM memories WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [group]);
    const primary = locked.rows.find((r) => r.id === id);
    if (!primary || primary.status === "superseded") throw new AppError("conflict", "This memory has already been superseded.");
    const extraIds = locked.rows.filter((r) => r.id !== id && r.id !== reuseCandidate?.id && ["active", "candidate"].includes(r.status)).map((r) => r.id);
    // an identical live row we do not know about yet (raced in after the lookup) is reused too
    const reuseRow =
      locked.rows.find((r) => r.id === reuseCandidate?.id && ["active", "candidate"].includes(r.status))?.id ??
      (await c.query<{ id: string }>("SELECT id FROM memories WHERE user_id = $1 AND status IN ('active','candidate') AND md5(lower(btrim(content))) = md5(lower(btrim($2))) AND id <> ALL($3::uuid[]) LIMIT 1 FOR UPDATE", [LOCAL_USER_ID, content, [id, ...extraIds]])).rows[0]?.id;
    const extraBefore = extraIds.length ? (await c.query<MemoryRow>(`SELECT ${COLS} FROM memories WHERE id = ANY($1::uuid[])`, [extraIds])).rows : [];
    // Retire the old rows first so an identical replacement text cannot collide with the live-content unique index.
    await c.query("UPDATE memories SET status = 'superseded', updated_at = now() WHERE id = ANY($1::uuid[])", [[id, ...extraIds]]);
    let ins: { rows: MemoryRow[] };
    if (reuseRow) {
      const before = (await c.query<MemoryRow>(`SELECT ${COLS} FROM memories WHERE id = $1`, [reuseRow])).rows[0];
      ins = await c.query<MemoryRow>(
        `UPDATE memories SET status = 'active', last_observed_at = now(), updated_at = now(),
           confidence = LEAST(1, GREATEST(confidence, $2) + 0.03), importance = LEAST(1, GREATEST(importance, $3) + 0.05),
           user_confirmed = user_confirmed OR $4 WHERE id = $1 RETURNING ${COLS}`,
        [reuseRow, opts.confidence ?? 0.9, opts.overrides?.importance ?? old.importance, opts.userConfirmed ?? true],
      );
      await logMemoryEvent(reuseRow, "reinforced", toMemoryDTO(before), toMemoryDTO(ins.rows[0]), `${opts.reason ?? "correction"}: this memory is now the replacement of an outdated fact`, c);
    } else {
      ins = await c.query<MemoryRow>(
        `INSERT INTO memories (user_id, type, kind, domain, content, source_conversation_id, source_message_id, source, confidence, importance, permanence, expires_at, status, user_confirmed, occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'active',$13,$14) RETURNING ${COLS}`,
        [
          LOCAL_USER_ID,
          old.type,
          opts.overrides?.kind ?? old.kind,
          opts.overrides?.domain !== undefined ? opts.overrides.domain : old.domain,
          content,
          opts.sourceConversationId ?? old.source_conversation_id,
          opts.sourceMessageId ?? null,
          opts.source ?? "manual",
          opts.confidence ?? 0.9,
          opts.overrides?.importance ?? old.importance,
          opts.overrides?.permanence ?? old.permanence,
          opts.overrides?.expiresAt !== undefined ? opts.overrides.expiresAt : old.expires_at,
          opts.userConfirmed ?? true,
          old.occurred_at,
        ],
      );
    }
    const upd = await c.query<MemoryRow>(`UPDATE memories SET superseded_by = $2, updated_at = now() WHERE id = $1 RETURNING ${COLS}`, [id, ins.rows[0].id]);
    // every retired copy points at the same replacement ⇒ the superseded_by chain stays consistent (no dangling/looping links)
    const extraAfter = extraIds.length ? (await c.query<MemoryRow>(`UPDATE memories SET superseded_by = $2, updated_at = now() WHERE id = ANY($1::uuid[]) RETURNING ${COLS}`, [extraIds, ins.rows[0].id])).rows : [];
    await logMemoryEvent(id, "superseded", toMemoryDTO(old), { supersededBy: ins.rows[0].id, newContent: content }, opts.reason, c);
    for (const b of extraBefore) await logMemoryEvent(b.id, "superseded", toMemoryDTO(b), { supersededBy: ins.rows[0].id, newContent: content }, `${opts.reason ?? "superseded"} (duplicate of an outdated fact)`, c);
    if (!reuseRow) await logMemoryEvent(ins.rows[0].id, "created", null, { content, replaces: [id, ...extraIds] }, opts.reason ?? "supersedes older memory", c);
    return { old: upd.rows[0], neu: ins.rows[0], extras: extraAfter };
  });
  await deleteEmbeddings("memory", [id, ...res.extras.map((e) => e.id)]);
  await embedMemory(res.neu.id, content);
  return { old: toMemoryDTO(res.old), new: toMemoryDTO(res.neu), alsoSuperseded: res.extras.map(toMemoryDTO) };
}

export async function listMemoryEvents(id: string) {
  const rows = await queryRows<{ id: string; event_type: string; before: unknown; after: unknown; reason: string | null; created_at: Date }>(
    "SELECT id, event_type, before, after, reason, created_at FROM memory_events WHERE memory_id = $1 ORDER BY created_at DESC, id",
    [id],
  );
  return rows.map((r) => ({ id: r.id, eventType: r.event_type, before: r.before, after: r.after, reason: r.reason, createdAt: r.created_at.toISOString() }));
}

/** Re-embed every active/candidate memory. Returns number of embeddings (re)written. */
export async function reindexMemories(): Promise<number> {
  const rows = await queryRows<{ id: string; content: string }>("SELECT id, content FROM memories WHERE user_id = $1 AND status IN ('active','candidate','disabled')", [LOCAL_USER_ID]);
  let n = 0;
  for (let i = 0; i < rows.length; i += 50) {
    n += await embedAndStore(rows.slice(i, i + 50).map((r) => ({ ownerType: "memory" as const, ownerId: r.id, text: r.content })));
  }
  return n;
}
