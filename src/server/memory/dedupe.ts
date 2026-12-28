import { embeddingsEnabled } from "@/server/ai/config";
import { LOCAL_USER_ID } from "@/server/config";
import { embedQuery } from "@/server/ai";
import { queryRows, toVectorLiteral } from "@/server/db";
import { logger } from "@/server/log";
import { normalizeText, tokenJaccard } from "@/server/util/similarity";
import type { MemoryType } from "@/shared/types";

/** Embedding cosine similarity needed (on top of every lexical guard below) to call two statements the same fact. */
export const DUPLICATE_EMBEDDING_THRESHOLD = 0.93;
/** Without embeddings (offline) a stricter lexical overlap is required. */
export const DUPLICATE_LEXICAL_THRESHOLD = 0.85;
/** Even with a high embedding score the two texts must share at least this much vocabulary. */
const MIN_LEXICAL_ANCHOR = 0.6;

const NEGATION = /\b(no longer|not|never|isn't|aren't|don't|doesn't|didn't|won't|cannot|can't|without|stopped|quit|used to|formerly)\b/i;

/**
 * "Salient" tokens are the ones that flip a fact when they differ: numbers and proper nouns (capitalised words that are
 * not the sentence's first word). "User lives in Lisbon" and "User lives in Berlin" have close embeddings but
 * different salient tokens, so they are NEVER treated as the same fact.
 */
export function salientTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\d+(?:[.,]\d+)*/g)) out.add(m[0].replace(/,/g, ""));
  const words = text.split(/\s+/);
  words.forEach((w, i) => {
    const clean = w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (i > 0 && /^\p{Lu}/u.test(clean) && clean.length > 1 && clean.toLowerCase() !== "user" && clean !== "I") out.add(clean.toLowerCase());
  });
  return out;
}

const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));

/** Lexical guards shared by every duplicate decision: salient tokens equal and the same negation polarity. */
export function compatibleFacts(a: string, b: string): boolean {
  return sameSet(salientTokens(a), salientTokens(b)) && NEGATION.test(a) === NEGATION.test(b);
}

const domainCompatible = (a: string | null, b: string | null) => !a || !b || a === b;

export interface LiveMemoryLite {
  id: string;
  content: string;
  type: MemoryType;
  domain: string | null;
  status: "active" | "candidate";
  importance: number;
  confidence: number;
}

export interface DuplicateQuery {
  content: string;
  type?: MemoryType;
  domain?: string | null;
  /** Ignore this memory (the one being superseded / edited). */
  excludeId?: string;
  /** Pre-computed embedding of `content` (avoids a second API call). */
  vector?: number[] | null;
  statuses?: Array<"active" | "candidate">;
  /**
   * "same" (default): the two statements are the same fact.
   * "correction": used when expanding a correction from the OLD memory — also retires memories that merely add detail to
   * the same old fact ("lives in Lisbon" / "lives in Lisbon, Portugal"), because the correction ("moved to Berlin")
   * makes all of them stale. Still requires the same type/domain, matching polarity and high semantic/lexical overlap.
   */
  mode?: "same" | "correction";
}

const CORRECTION_EMBEDDING_THRESHOLD = 0.85;
const CORRECTION_CONTAINMENT = 0.75;
const CORRECTION_CONTAINMENT_OFFLINE = 0.9;

const contentTokens = (s: string) => new Set(normalizeText(s).split(" ").filter((t) => t.length > 2));
function containment(a: string, b: string): number {
  const ta = contentTokens(a);
  const tb = contentTokens(b);
  const min = Math.min(ta.size, tb.size);
  if (!min) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / min;
}
const subsetEitherWay = (a: Set<string>, b: Set<string>) => [...a].every((x) => b.has(x)) || [...b].every((x) => a.has(x));

/**
 * Finds live (active/candidate) memories that state THE SAME FACT as `content`:
 *   exact normalised equality, OR (same type, compatible domain, same salient tokens/polarity, and either
 *   embedding similarity ≥ 0.93 with ≥ 60% shared vocabulary, or — offline — token overlap ≥ 85%).
 * Deliberately conservative: a missed duplicate costs a redundant row; a false duplicate would swallow a real change.
 */
export async function findLiveDuplicates(q: DuplicateQuery): Promise<LiveMemoryLite[]> {
  const statuses = q.statuses ?? ["active", "candidate"];
  const rows = await queryRows<{ id: string; content: string; type: MemoryType; domain: string | null; status: "active" | "candidate"; importance: number; confidence: number }>(
    `SELECT id, content, type, domain, status, importance, confidence FROM memories
     WHERE user_id = $1 AND status = ANY($2::text[]) AND ($3::uuid IS NULL OR id <> $3::uuid)
     ORDER BY created_at DESC LIMIT 5000`,
    [LOCAL_USER_ID, statuses, q.excludeId ?? null],
  );
  if (!rows.length) return [];
  const norm = normalizeText(q.content);
  const hits = new Map<string, LiveMemoryLite>();

  for (const r of rows) {
    if (normalizeText(r.content) === norm) hits.set(r.id, r); // exact, whatever the type/domain
  }

  const correction = q.mode === "correction";
  const candidates = rows.filter(
    (r) =>
      !hits.has(r.id) &&
      (!q.type || r.type === q.type) &&
      domainCompatible(q.domain ?? null, r.domain) &&
      (correction
        ? NEGATION.test(q.content) === NEGATION.test(r.content) && subsetEitherWay(salientTokens(q.content), salientTokens(r.content))
        : compatibleFacts(q.content, r.content)),
  );
  if (!candidates.length) return [...hits.values()];

  let sims = new Map<string, number>();
  if (embeddingsEnabled()) try {
    const v = q.vector ?? (await embedQuery(q.content));
    const sim = await queryRows<{ id: string; sim: number }>(
      `SELECT e.owner_id AS id, 1 - (e.embedding <=> $2::vector) AS sim FROM embeddings e
       WHERE e.owner_type = 'memory' AND e.owner_id = ANY($1::uuid[])`,
      [candidates.map((c) => c.id), toVectorLiteral(v)],
    );
    sims = new Map(sim.map((s) => [s.id, Number(s.sim)]));
  } catch (e) {
    logger().info({ err: (e as Error).message }, "duplicate check: embeddings unavailable, using lexical match only");
  }

  for (const c of candidates) {
    const sim = sims.get(c.id);
    const jac = tokenJaccard(q.content, c.content);
    const dup = correction
      ? sim !== undefined
        ? sim >= CORRECTION_EMBEDDING_THRESHOLD && containment(q.content, c.content) >= CORRECTION_CONTAINMENT
        : containment(q.content, c.content) >= CORRECTION_CONTAINMENT_OFFLINE
      : sim !== undefined
        ? sim >= DUPLICATE_EMBEDDING_THRESHOLD && jac >= MIN_LEXICAL_ANCHOR
        : jac >= DUPLICATE_LEXICAL_THRESHOLD;
    if (dup) hits.set(c.id, c);
  }
  return [...hits.values()];
}
