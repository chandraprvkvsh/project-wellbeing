import type { EmbeddingScopeRequest } from "@/shared/api";
import { query } from "@/server/db";
import { logger } from "@/server/log";
import { embedPersonalGeneric, rebuildKnowledge, reindexMemoriesAndContext } from "@/server/data/integrations";

type Scope = EmbeddingScopeRequest["scope"];

export const PERSONAL_OWNER_TYPES = ["memory", "context_document", "conversation_summary", "message", "goal", "note"] as const;

/** Deletes stored vectors for a scope. `all` also empties the embedding cache (it holds vectors of private text). */
export async function clearVectors(scope: Scope): Promise<{ cleared: number }> {
  let cleared = 0;
  if (scope === "personal" || scope === "all") {
    cleared += (await query("DELETE FROM embeddings WHERE owner_type = ANY($1::text[])", [PERSONAL_OWNER_TYPES])).rowCount ?? 0;
  }
  if (scope === "knowledge" || scope === "all") {
    cleared += (await query("DELETE FROM embeddings WHERE owner_type = 'knowledge_chunk'")).rowCount ?? 0;
    // Chunks stay (text is intact) but are no longer searchable by vector until rebuilt: reflect that in the status columns.
    await query("UPDATE knowledge_documents SET status = 'chunked', updated_at = now() WHERE status = 'embedded'");
    await query("UPDATE knowledge_sources SET ingestion_status = 'partial', updated_at = now() WHERE ingestion_status = 'ingested'");
  }
  if (scope === "all") cleared += (await query("DELETE FROM embedding_cache")).rowCount ?? 0;
  logger().info({ scope, cleared }, "vectors cleared");
  return { cleared };
}

/**
 * Re-embeds everything in scope that lacks an up-to-date vector (missing row, changed text or changed model).
 * Cost-aware: unchanged text is skipped by `embedAndStore` and identical text is served from `embedding_cache`.
 */
export async function rebuildEmbeddings(scope: Scope): Promise<{ embedded: number; warnings: string[] }> {
  let embedded = 0;
  const warnings: string[] = [];
  if (scope === "personal" || scope === "all") {
    const r = await reindexMemoriesAndContext();
    embedded += r.embedded;
    warnings.push(...r.warnings);
    try {
      embedded += await embedPersonalGeneric();
    } catch (e) {
      warnings.push(`Summary/goal re-embedding failed: ${(e as Error).message}`);
    }
  }
  if (scope === "knowledge" || scope === "all") {
    try {
      const n = await rebuildKnowledge();
      embedded += n;
      // documents whose chunks are now all embedded go back to `embedded`
      await query(
        `UPDATE knowledge_documents d SET status = 'embedded', updated_at = now()
         WHERE d.status = 'chunked' AND NOT EXISTS (
           SELECT 1 FROM knowledge_chunks c WHERE c.document_id = d.id AND NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.owner_type = 'knowledge_chunk' AND e.owner_id = c.id))`,
      );
      await query(
        `UPDATE knowledge_sources s SET ingestion_status = 'ingested', updated_at = now()
         WHERE s.ingestion_status = 'partial' AND EXISTS (SELECT 1 FROM knowledge_documents d WHERE d.source_id = s.id)
           AND NOT EXISTS (SELECT 1 FROM knowledge_documents d WHERE d.source_id = s.id AND d.status <> 'embedded')`,
      );
    } catch (e) {
      warnings.push(`Knowledge re-embedding failed: ${(e as Error).message}`);
    }
  }
  logger().info({ scope, embedded, warnings: warnings.length }, "embeddings rebuilt");
  return { embedded, warnings };
}
