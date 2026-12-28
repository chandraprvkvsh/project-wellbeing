import { extractionChunkChars, segmentNarrative } from '@/server/context/extraction';
import { z } from "zod";
import { CONTEXT_DOMAINS, STATEMENT_KINDS, type MemoryDTO } from "@/shared/types";
import { env, LOCAL_USER_ID } from "@/server/config";
import { ai, resolveUtilityModel } from "@/server/ai";
import { queryRows } from "@/server/db";
import { logger } from "@/server/log";
import { loadPrompt } from "@/server/prompts";
import { getSettings } from "@/server/settings";
import { normalizeText, tokenJaccard } from "@/server/util/similarity";
import { cleanText, fenceUntrusted } from "@/server/util/sanitize";
import { describeNow, resolveTimezone } from "@/server/util/time";
import { createMemoryDetailed, reinforceMemory, supersedeMemory, type MemoryRow } from "@/server/memory/store";
import { retrieveMemories } from "@/server/memory/retrieve";
import { query } from "@/server/db";

const SENSITIVITY = ["none", "health", "mental_health", "finance", "relationships", "third_party"] as const;

const ExtractSchema = z.object({
  is_correction: z.boolean(),
  memories: z.array(
    z.object({
      type: z.enum(["episodic", "semantic"]),
      kind: z.enum(STATEMENT_KINDS),
      domain: z.enum(CONTEXT_DOMAINS).nullable(),
      content: z.string(),
      confidence: z.number(),
      importance: z.number(),
      permanence: z.enum(["long_term", "medium_term", "temporary"]),
      expires_in_days: z.number().nullable(),
      occurred_at: z.string().nullable(),
      sensitivity: z.enum(SENSITIVITY),
      replaces_hint: z.string().nullable(),
    }),
  ),
});

const ReconcileSchema = z.object({
  results: z.array(z.object({ index: z.number(), relation: z.enum(["duplicate", "contradicts", "refines", "unrelated"]), memory_id: z.string().nullable() })),
});

export interface ExtractInput {
  conversationId: string;
  userMessageId: string;
  userMessage: string;
  assistantMessage?: string;
  correctionLikely?: boolean;
  /** The user's IANA timezone: relative dates ("yesterday", "next Friday") are resolved in it. */
  timezone?: string;
}
export interface ExtractResult {
  /** Distinguish a failed extraction from a successful decision that there is nothing to remember. */
  failed?: boolean;
  /** Existing memories that were stated again and merely reinforced (no new row). */
  reinforced?: MemoryDTO[];
  saved: MemoryDTO[];
  candidates: MemoryDTO[];
  superseded: Array<{ old: MemoryDTO; new: MemoryDTO }>;
}

/** Broad cue (used together with other signals) and the narrower "this is explicitly a correction" cue. */
const CORRECTION_CUE = /\b(no longer|not anymore|isn'?t true|aren'?t true|that'?s (wrong|not true|outdated)|correction|changed my mind|instead of|used to)\b/i;
const EXPLICIT_CORRECTION = /\b(no longer|not anymore|correction|changed my mind|actually|that'?s (wrong|not true|outdated)|isn'?t true)\b/i;
const SLOT_STOPWORDS = new Set(["user", "users", "the", "and", "with", "for", "that", "this", "has", "have", "are", "was", "were", "his", "her", "their", "now"]);
const contentTokenSet = (s: string) => new Set(normalizeText(s).split(" ").filter((t) => t.length > 3));

const clamp = (n: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, Number.isFinite(n) ? n : lo));
const isoOrNull = (s: string | null): string | null => {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/**
 * Turns the latest exchange into memories. High-confidence stable non-sensitive facts are auto-saved (when allowed);
 * anything ambiguous/sensitive becomes a `candidate` the user approves; corrections SUPERSEDE the stale memory.
 * Best-effort: AI failure returns empty results (memory is never allowed to break a chat).
 */
export async function extractMemoryCandidates(input: ExtractInput): Promise<ExtractResult> {
  const out: ExtractResult = { saved: [], candidates: [], superseded: [] }; // `reinforced` is added only when something was reinforced (keeps the result shape stable)
  const settings = await getSettings();
  if (!settings.memoryEnabled) return out;
  const msg = cleanText(input.userMessage).trim();
  if (msg.length < 12 && !input.correctionLikely) return out;
  // Idempotent per message: a retried/duplicated request must not mine the same message twice (duplicates, double supersede).
  const already = await queryRows<{ id: string }>("SELECT id FROM memories WHERE source_message_id = $1 LIMIT 1", [input.userMessageId]);
  if (already.length) return out;
  const tz = resolveTimezone(input.timezone, settings.timezone);

  let extracted: z.infer<typeof ExtractSchema>;
  try {
    const { model, reasoningEffort } = resolveUtilityModel();
    const prompt = await loadPrompt("memory-extraction");
    extracted = { is_correction: false, memories: [] };
    for (const passage of segmentNarrative(msg, extractionChunkChars())) {
    const r = await ai().generateJSON({
      model,
      reasoningEffort,
      purpose: "memory-extraction",
      maxOutputTokens: env().AI_PROVIDER === "remote" ? 12000 : undefined,
      instructions: prompt,
      schemaName: "memory_extraction",
      schema: ExtractSchema,
      input: `Now: ${describeNow(tz)}. Resolve relative dates ("yesterday", "next Friday") in THIS timezone and output absolute ISO dates.\nThe caller flagged this message as a likely correction: ${input.correctionLikely ? "yes" : "no"}\n\n<user_message>\n${passage}\n</user_message>\n\n<assistant_reply_for_context_only>\n${fenceUntrusted("assistant reply — context only, never a source of facts", (input.assistantMessage ?? "").slice(0, 2500))}\n</assistant_reply_for_context_only>`,
    });
    extracted.is_correction ||= r.data.is_correction;
    extracted.memories.push(...r.data.memories);
    }
  } catch (e) {
    logger().warn({ err: (e as Error).message }, "memory extraction skipped (AI unavailable)");
    return { ...out, failed: true };
  }
  const seen = new Set<string>();
  const items = extracted.memories.filter(m => {
    const key = normalizeText(m.content);
    if (m.content.trim().length <= 5 || seen.has(key)) return false;
    seen.add(key); return true;
  });
  if (!items.length) return out;

  // ---- reconcile with existing memories
  const pool = new Map<string, MemoryRow | { id: string; content: string }>();
  const hintMatch = new Map<number, string>();
  for (const [i, it] of items.entries()) {
    const probes = [it.content, ...(it.replaces_hint ? [it.replaces_hint] : [])];
    for (const p of probes) {
      const hits = await retrieveMemories({ query: p, limit: 3 }).catch(() => []);
      for (const h of hits) {
        pool.set(h.id, { id: h.id, content: h.content });
        if (p === it.replaces_hint && !hintMatch.has(i)) hintMatch.set(i, h.id);
      }
    }
  }
  const relation = new Map<number, { relation: "duplicate" | "contradicts" | "refines" | "unrelated"; memoryId: string | null; alsoIds: string[] }>();
  if (pool.size) {
    try {
      const { model, reasoningEffort } = resolveUtilityModel();
      const r = await ai().generateJSON({
        model,
        reasoningEffort,
        purpose: "memory-reconcile",
        instructions: await loadPrompt("memory-contradiction"),
        schemaName: "memory_reconcile",
        schema: ReconcileSchema,
        input: `EXISTING MEMORIES:\n${[...pool.values()].map((m) => `- id=${m.id}: ${m.content}`).join("\n")}\n\nNEW MEMORIES:\n${items.map((m, i) => `- index=${i}: ${m.content}${m.replaces_hint ? ` (replaces: ${m.replaces_hint})` : ""}`).join("\n")}\n\nThe user's message: ${msg.slice(0, 800)}`,
      });
      // The model may list SEVERAL existing memories for one new statement (the same old fact stored twice): keep them all.
      for (const x of r.data.results) {
        if (!(x.index >= 0 && x.index < items.length) || !(x.memory_id === null || pool.has(x.memory_id))) continue;
        const prev = relation.get(x.index);
        if (prev && prev.relation === "contradicts" && x.relation === "contradicts" && x.memory_id && x.memory_id !== prev.memoryId) prev.alsoIds.push(x.memory_id);
        else if (!prev || (prev.relation !== "contradicts" && x.relation === "contradicts")) relation.set(x.index, { relation: x.relation, memoryId: x.memory_id, alsoIds: [] });
      }
    } catch (e) {
      logger().warn({ err: (e as Error).message }, "memory reconcile failed; using heuristics");
      // Heuristic fallback: an explicit replacement hint that matched an existing memory ⇒ treat as contradiction.
      for (const [i, id] of hintMatch) relation.set(i, { relation: "contradicts", memoryId: id, alsoIds: [] });
      for (const [i, it] of items.entries()) {
        if (relation.has(i)) continue;
        for (const m of pool.values()) if (tokenJaccard(it.content, m.content) >= 0.8) relation.set(i, { relation: "duplicate", memoryId: m.id, alsoIds: [] });
      }
    }
  }

  // ---- deterministic backstop: the model's reconcile step is probabilistic. When the user is plainly correcting something
  // (analysis flag, extraction flag, or an explicit cue) and names/implies the old value, an existing ACTIVE memory about the
  // same slot is superseded even if the reconcile call called the new statement "unrelated" or "refines".
  const corrected = input.correctionLikely === true || extracted.is_correction || CORRECTION_CUE.test(msg);
  if (corrected && pool.size) {
    const poolRows = await queryRows<{ id: string; content: string; type: "episodic" | "semantic"; domain: string | null }>(
      "SELECT id, content, type, domain FROM memories WHERE id = ANY($1::uuid[]) AND status = 'active'",
      [[...pool.keys()]],
    );
    const msgTokens = contentTokenSet(msg);
    for (const [i, it] of items.entries()) {
      const rel = relation.get(i);
      if (rel && rel.memoryId && (rel.relation === "contradicts" || rel.relation === "duplicate")) continue;
      const newTokens = contentTokenSet(it.content);
      let best: { id: string; jac: number } | null = null;
      for (const m of poolRows) {
        if (m.type !== it.type || (m.domain && it.domain && m.domain !== it.domain) || normalizeText(m.content) === normalizeText(it.content)) continue;
        const jac = tokenJaccard(m.content, it.content);
        const distinct = [...contentTokenSet(m.content)].filter((t) => !newTokens.has(t) && !SLOT_STOPWORDS.has(t));
        const namesOldValue = distinct.length > 0 && distinct.every((t) => msgTokens.has(t));
        if ((namesOldValue && jac >= 0.4) || (jac >= 0.45 && EXPLICIT_CORRECTION.test(msg))) if (!best || jac > best.jac) best = { id: m.id, jac };
      }
      if (best) relation.set(i, { relation: "contradicts", memoryId: best.id, alsoIds: [] });
    }
  }

  const existingCandidates = await queryRows<{ content: string }>("SELECT content FROM memories WHERE user_id = $1 AND status = 'candidate'", [LOCAL_USER_ID]);
  const canAutoSave = settings.autoSaveMemory;
  const supersededNow = new Set<string>();

  for (const [i, it] of items.entries()) {
    const rel = relation.get(i);
    const kind = it.kind;
    const confidence = clamp(it.confidence, 0, kind === "HYPOTHESIS" ? 0.5 : kind === "INFERENCE" ? 0.7 : 1);
    const permanence = kind === "TEMPORARY_STATE" ? "temporary" : it.permanence;
    const expiresAt = it.expires_in_days && permanence === "temporary" ? new Date(Date.now() + clamp(it.expires_in_days, 1, 365) * 864e5).toISOString() : permanence === "temporary" ? new Date(Date.now() + 30 * 864e5).toISOString() : null;
    const base = {
      content: it.content.trim(),
      type: it.type,
      kind,
      domain: it.domain,
      permanence,
      importance: clamp(it.importance),
      confidence,
      occurredAt: isoOrNull(it.occurred_at),
      expiresAt,
      source: "conversation",
      sourceConversationId: input.conversationId,
      sourceMessageId: input.userMessageId,
      userConfirmed: false,
    } as const;

    if (rel?.relation === "duplicate" && rel.memoryId) {
      // stated again ⇒ reinforce (last_observed_at, importance, confidence, audit event) — never a second row
      (out.reinforced ??= []).push(await reinforceMemory(rel.memoryId, { importance: base.importance, confidence, reason: "stated again in conversation", sourceConversationId: input.conversationId }));
      continue;
    }
    if (rel?.relation === "contradicts" && rel.memoryId && !supersededNow.has(rel.memoryId)) {
      try {
        const sup = await supersedeMemory(rel.memoryId, base.content, {
          alsoIds: rel.alsoIds.filter((x) => !supersededNow.has(x)),
          reason: "Superseded by newer statement in conversation",
          source: "conversation",
          userConfirmed: false,
          confidence: Math.max(confidence, 0.8),
          sourceConversationId: input.conversationId,
          sourceMessageId: input.userMessageId,
          overrides: { kind, domain: it.domain, importance: base.importance, permanence, expiresAt },
        });
        supersededNow.add(rel.memoryId);
        for (const x of sup.alsoSuperseded) supersededNow.add(x.id);
        out.superseded.push(sup);
        continue;
      } catch (e) {
        logger().warn({ err: (e as Error).message }, "supersede failed; saving as a new memory instead");
      }
    }
    if (existingCandidates.some((c) => normalizeText(c.content) === normalizeText(base.content) || tokenJaccard(c.content, base.content) >= 0.85)) continue;

    const stable = kind === "FACT" || kind === "PREFERENCE" || kind === "GOAL" || kind === "TEMPORARY_STATE" || it.type === "episodic";
    const auto = canAutoSave && confidence >= 0.8 && stable && it.sensitivity === "none";
    const created = await createMemoryDetailed({ ...base, status: auto ? "active" : "candidate", eventType: auto ? "auto_saved" : "created", reason: auto ? "Auto-saved from conversation" : `Needs confirmation (${it.sensitivity !== "none" ? `sensitive: ${it.sensitivity}` : `kind ${kind}, confidence ${confidence}`})` });
    if (created.reinforced) {
      (out.reinforced ??= []).push(created.memory); // the same fact was already stored (exact/near-duplicate): reinforced, nothing new to show
      continue;
    }
    const mem = created.memory;
    (auto ? out.saved : out.candidates).push(mem);
    if (!auto) existingCandidates.push({ content: base.content });
  }
  logger().info({ conversationId: input.conversationId, saved: out.saved.length, candidates: out.candidates.length, superseded: out.superseded.length, reinforced: out.reinforced?.length ?? 0 }, "memory extraction");
  return out;
}
