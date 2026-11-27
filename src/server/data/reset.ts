import fs from "node:fs/promises";
import path from "node:path";
import { dataPaths, LOCAL_USER_ID } from "@/server/config";
import { tx } from "@/server/db";
import { AppError } from "@/server/errors";
import { logger } from "@/server/log";
import { ensureContextDocsSafe } from "@/server/data/integrations";
import { PERSONAL_OWNER_TYPES } from "@/server/data/vectors";

export const RESET_CONFIRMATION = "DELETE ALL PERSONAL DATA";

export interface ResetOptions {
  confirm: string;
  /** Also delete the public knowledge base (sources, chunks, vectors, downloaded files). Default false. */
  includeKnowledge?: boolean;
  /** Keep timestamped backups in data/backups (they contain personal data, so they are deleted by default). */
  keepBackups?: boolean;
}

/**
 * Preference keys that survive a reset. Everything else is wiped — advice style, the generated profile, prompt overrides
 * and the UI's first-run guide state (`setup`), so the guide shows again after a full reset.
 */
export const PREFERENCES_KEPT_ON_RESET = ["settings"] as const;

let running = false;

/** Removes everything inside `dir` except `.gitkeep`, returning how many top-level entries were deleted. */
async function emptyDir(dir: string): Promise<number> {
  let entries: string[] = [];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return 0;
  }
  let n = 0;
  for (const name of entries) {
    if (name === ".gitkeep") continue;
    await fs.rm(path.join(dir, name), { recursive: true, force: true });
    n += 1;
  }
  return n;
}

/**
 * "Delete all personal data". Wipes conversations, memories, context (DB + Markdown files), goals, feedback, logs,
 * personal vectors + the embedding cache, USER_PRIVATE documents and local exports/backups. Public knowledge is
 * preserved unless `includeKnowledge`. App `settings` are kept; advice preferences, profile and prompt overrides are reset.
 */
export async function resetPersonalData(opts: ResetOptions): Promise<{ deleted: Record<string, number> }> {
  if (opts.confirm !== RESET_CONFIRMATION) throw new AppError("bad_request", `Confirmation text must be exactly "${RESET_CONFIRMATION}".`);
  if (running) throw new AppError("conflict", "A reset is already in progress.");
  running = true;
  try {
    const deleted: Record<string, number> = {};
    await tx(async (c) => {
      const del = async (label: string, sql: string, params: unknown[] = []) => {
        deleted[label] = (await c.query(sql, params)).rowCount ?? 0;
      };
      await del("tool_calls", "DELETE FROM tool_calls");
      await del("web_research_logs", "DELETE FROM web_research_logs");
      await del("retrieval_logs", "DELETE FROM retrieval_logs");
      await del("feedback", "DELETE FROM feedback");
      await del("conversation_summaries", "DELETE FROM conversation_summaries");
      await del("messages", "DELETE FROM messages");
      await del("conversations", "DELETE FROM conversations WHERE user_id = $1", [LOCAL_USER_ID]);
      await del("memory_events", "DELETE FROM memory_events");
      await del("memories", "DELETE FROM memories WHERE user_id = $1", [LOCAL_USER_ID]);
      await del("context_narratives", "DELETE FROM context_narratives WHERE user_id=$1", [LOCAL_USER_ID]);
      await del("context_candidates", "DELETE FROM context_candidates");
      await del("life_context_versions", "DELETE FROM life_context_versions");
      await del("life_context_documents", "DELETE FROM life_context_documents WHERE user_id = $1", [LOCAL_USER_ID]);
      await del("goals", "DELETE FROM goals WHERE user_id = $1", [LOCAL_USER_ID]);
      await del("preferences", "DELETE FROM preferences WHERE user_id = $1 AND NOT (key = ANY($2::text[]))", [LOCAL_USER_ID, [...PREFERENCES_KEPT_ON_RESET]]);
      await del("personal_embeddings", "DELETE FROM embeddings WHERE owner_type = ANY($1::text[])", [PERSONAL_OWNER_TYPES]);
      // vectors of private text must not survive: the cache maps text-hash → vector
      await del("embedding_cache", "DELETE FROM embedding_cache");
      if (opts.includeKnowledge) {
        await del("knowledge_embeddings", "DELETE FROM embeddings WHERE owner_type = 'knowledge_chunk'");
        await del("knowledge_sources", "DELETE FROM knowledge_sources");
      } else {
        await del("private_knowledge_embeddings", `DELETE FROM embeddings WHERE owner_type = 'knowledge_chunk' AND owner_id IN
          (SELECT c.id FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id WHERE s.visibility = 'USER_PRIVATE')`);
        await del("private_knowledge_sources", "DELETE FROM knowledge_sources WHERE visibility = 'USER_PRIVATE'");
      }
      await del("ingestion_jobs_orphaned", "DELETE FROM ingestion_jobs WHERE source_id IS NULL");
    });

    const p = dataPaths();
    deleted.files_uploads = await emptyDir(p.uploads);
    deleted.files_context = await emptyDir(p.context);
    deleted.files_exports = await emptyDir(p.exports);
    if (!opts.keepBackups) deleted.files_backups = await emptyDir(p.backups);
    if (opts.includeKnowledge) deleted.files_knowledge = await emptyDir(p.knowledge);

    await ensureContextDocsSafe(); // recreate blank templates so the app keeps working
    logger().warn({ deleted, includeKnowledge: !!opts.includeKnowledge }, "personal data reset");
    return { deleted };
  } finally {
    running = false;
  }
}
