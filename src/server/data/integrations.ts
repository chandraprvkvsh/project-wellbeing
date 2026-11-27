/**
 * The ONLY place the data module touches other domain modules (context / memory / rag). Keeping the coupling in one
 * file makes the module contracts easy to audit. Every call degrades to a warning instead of failing.
 */
import type { ContextDocSlug, ContextEvidenceStatement } from "@/shared/types";
import { logger } from "@/server/log";
import { queryRows } from "@/server/db";
import { embedAndStore, type EmbedItem } from "@/server/ai";

export async function ensureContextDocsSafe(): Promise<void> {
  try {
    const { ensureContextDocs } = await import("@/server/context");
    await ensureContextDocs();
  } catch (e) {
    logger().warn({ err: (e as Error).message }, "ensureContextDocs unavailable");
  }
}

export async function saveContextVersion(slug: ContextDocSlug, content: string, opts: { changeSummary: string; evidence?: unknown }): Promise<void> {
  const { saveContextDoc } = await import("@/server/context");
  const evidence = Array.isArray(opts.evidence) ? (opts.evidence as ContextEvidenceStatement[]) : undefined;
  await saveContextDoc(slug, content, { source: "import", changeSummary: opts.changeSummary, evidence });
}

const PAGE = 100;

async function embedPaged(sql: string, toItem: (r: Record<string, unknown>) => EmbedItem | null): Promise<number> {
  let cursor = "00000000-0000-0000-0000-000000000000";
  let embedded = 0;
  for (;;) {
    const rows = await queryRows<Record<string, unknown> & { id: string }>(`${sql} AND id > $1 ORDER BY id LIMIT ${PAGE}`, [cursor]);
    if (!rows.length) break;
    cursor = rows[rows.length - 1].id;
    const items = rows.map(toItem).filter((x): x is EmbedItem => !!x);
    embedded += await embedAndStore(items);
    if (rows.length < PAGE) break;
  }
  return embedded;
}

/** Personal, non-module-owned vectors: conversation summaries, goals, important messages. */
export async function embedPersonalGeneric(): Promise<number> {
  let n = 0;
  n += await embedPaged("SELECT id, coalesce(topic, '') AS topic, content FROM conversation_summaries WHERE true", (r) => ({
    ownerType: "conversation_summary",
    ownerId: r.id as string,
    text: `${r.topic ? `${r.topic}\n` : ""}${r.content as string}`,
  }));
  n += await embedPaged("SELECT id, title, coalesce(description, '') AS description FROM goals WHERE status = 'active'", (r) => ({
    ownerType: "goal",
    ownerId: r.id as string,
    text: `${r.title as string}\n${r.description as string}`.trim(),
  }));
  n += await embedPaged("SELECT id, content FROM messages WHERE important", (r) => ({ ownerType: "message", ownerId: r.id as string, text: r.content as string }));
  return n;
}

/** Memories + context documents: use the owning modules' reindexers (they know their own embedding layout). */
export async function reindexMemoriesAndContext(): Promise<{ embedded: number; warnings: string[] }> {
  let embedded = 0;
  const warnings: string[] = [];
  try {
    const { reindexMemories } = await import("@/server/memory");
    embedded += await reindexMemories();
  } catch (e) {
    warnings.push(`Memory re-embedding failed: ${(e as Error).message}`);
  }
  try {
    const { reindexContext } = await import("@/server/context");
    embedded += await reindexContext();
  } catch (e) {
    warnings.push(`Context re-embedding failed: ${(e as Error).message}`);
  }
  return { embedded, warnings };
}

export async function reindexAfterImport(_what: { memories: boolean }): Promise<string[]> {
  void _what;
  const { warnings } = await reindexMemoriesAndContext();
  try {
    await embedPersonalGeneric();
  } catch (e) {
    warnings.push(`Summary re-embedding failed: ${(e as Error).message}`);
  }
  return warnings;
}

export async function rebuildKnowledge(): Promise<number> {
  const { rebuildKnowledgeEmbeddings } = await import("@/server/rag");
  return rebuildKnowledgeEmbeddings();
}
