import { env } from "@/server/config";
import { tx } from "@/server/db";
import { logger, rotateLogsIfNeeded } from "@/server/log";
import { healStaleStreaming } from "@/server/conversations";
import { diskStatus, type DiskStatus } from "@/server/util/disk";

export interface MaintenanceReport {
  dryRun: boolean;
  expiredMemories: number;
  prunedLogs: { retrieval_logs: number; tool_calls: number; web_research_logs: number };
  embeddingCachePruned: number;
  orphanEmbeddingsRemoved: number;
  healedStreaming: number;
  logsRotated: boolean;
  backupsPruned: number;
  disk: DiskStatus | null;
  ms: number;
}

class DryRunRollback extends Error {}

const ORPHAN_EMBEDDINGS_SQL = [
  "DELETE FROM embeddings e WHERE e.owner_type = 'memory' AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = e.owner_id)",
  "DELETE FROM embeddings e WHERE e.owner_type = 'conversation_summary' AND NOT EXISTS (SELECT 1 FROM conversation_summaries s WHERE s.id = e.owner_id)",
  "DELETE FROM embeddings e WHERE e.owner_type = 'context_document' AND NOT EXISTS (SELECT 1 FROM context_sections c WHERE c.id = e.owner_id)",
  "DELETE FROM embeddings e WHERE e.owner_type = 'message' AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = e.owner_id)",
  "DELETE FROM embeddings e WHERE e.owner_type = 'goal' AND NOT EXISTS (SELECT 1 FROM goals g WHERE g.id = e.owner_id)",
  "DELETE FROM embeddings e WHERE e.owner_type = 'knowledge_chunk' AND NOT EXISTS (SELECT 1 FROM knowledge_chunks k WHERE k.id = e.owner_id)",
];

/**
 * Idempotent housekeeping. NEVER deletes user content (conversations, memories, context, documents): it only
 *  - disables memories whose expiry date has passed (they stay visible and re-enable-able in the Memories page),
 *  - prunes old diagnostic logs (retrieval/tool/web-research traces) and the re-creatable embedding cache,
 *  - removes embeddings whose owner no longer exists, heals orphaned "streaming" replies,
 *  - rotates data/logs/app.log and enforces the backup retention.
 * `dryRun` reports what would change and rolls everything back.
 */
export async function runMaintenance(opts: { dryRun?: boolean } = {}): Promise<MaintenanceReport> {
  const t0 = performance.now();
  const e = env();
  const dryRun = opts.dryRun === true;
  const report: MaintenanceReport = {
    dryRun,
    expiredMemories: 0,
    prunedLogs: { retrieval_logs: 0, tool_calls: 0, web_research_logs: 0 },
    embeddingCachePruned: 0,
    orphanEmbeddingsRemoved: 0,
    healedStreaming: 0,
    logsRotated: false,
    backupsPruned: 0,
    disk: null,
    ms: 0,
  };

  try {
    await tx(async (c) => {
      const expired = await c.query<{ id: string }>(
        `UPDATE memories SET status = 'disabled', updated_at = now()
         WHERE status IN ('active', 'candidate') AND expires_at IS NOT NULL AND expires_at < now() RETURNING id`,
      );
      report.expiredMemories = expired.rowCount ?? 0;
      for (const r of expired.rows) await c.query("INSERT INTO memory_events (memory_id, event_type, reason) VALUES ($1, 'expired', 'temporary memory reached its expiry date')", [r.id]);

      if (e.LOG_RETENTION_DAYS > 0) {
        for (const table of ["retrieval_logs", "tool_calls", "web_research_logs"] as const) {
          const r = await c.query(`DELETE FROM ${table} WHERE created_at < now() - make_interval(days => $1::int)`, [e.LOG_RETENTION_DAYS]);
          report.prunedLogs[table] = r.rowCount ?? 0;
        }
      }
      if (e.MAX_EMBEDDING_CACHE_ROWS > 0) {
        const r = await c.query("DELETE FROM embedding_cache WHERE ctid IN (SELECT ctid FROM embedding_cache ORDER BY created_at DESC OFFSET $1)", [e.MAX_EMBEDDING_CACHE_ROWS]);
        report.embeddingCachePruned = r.rowCount ?? 0;
      }
      for (const sql of ORPHAN_EMBEDDINGS_SQL) report.orphanEmbeddingsRemoved += (await c.query(sql)).rowCount ?? 0;
      if (dryRun) throw new DryRunRollback();
    });
  } catch (err) {
    if (!(err instanceof DryRunRollback)) throw err;
  }

  if (!dryRun) {
    report.healedStreaming = await healStaleStreaming();
    report.logsRotated = rotateLogsIfNeeded().rotated;
    const { pruneBackups, backupKeep } = await import("@/server/data/backup");
    report.backupsPruned = await pruneBackups(backupKeep());
  }
  report.disk = await diskStatus();
  report.ms = Math.round(performance.now() - t0);
  logger().info({ ...report, disk: report.disk ? { freeMb: report.disk.freeMb, level: report.disk.level } : null }, "maintenance");
  return report;
}

/** Cheap checks to run at every server start: heal replies orphaned by a crash/kill -9, rotate an oversized log. */
export async function runStartupChecks(): Promise<{ healedStreaming: number; logsRotated: boolean }> {
  const logsRotated = rotateLogsIfNeeded().rotated;
  const healedStreaming = await healStaleStreaming(undefined, { activeIds: [], graceSeconds: 0 });
  if (healedStreaming) logger().warn({ healedStreaming }, "marked replies interrupted by a previous crash as errored");
  return { healedStreaming, logsRotated };
}

const g = globalThis as unknown as { __pwMaintenanceTimer?: ReturnType<typeof setInterval> };
/** Starts the low-frequency automatic maintenance (first run 2 min after start, then daily). Idempotent; unref'd. */
export function startMaintenanceTimer(intervalMs = 24 * 3600_000): void {
  if (g.__pwMaintenanceTimer) return;
  const run = () => runMaintenance().catch((err) => logger().warn({ err: (err as Error).message }, "maintenance failed"));
  const first = setTimeout(run, 120_000);
  first.unref?.();
  g.__pwMaintenanceTimer = setInterval(run, intervalMs);
  g.__pwMaintenanceTimer.unref?.();
}

/**
 * Entry point for `src/instrumentation.ts` (Next's server hook): `await registerMaintenance()` inside `register()`.
 * Idempotent (HMR-safe). Runs the cheap startup checks now and schedules the daily maintenance run.
 */
export async function registerMaintenance(): Promise<void> {
  try {
    await runStartupChecks();
  } catch (e) {
    logger().warn({ err: (e as Error).message }, "startup checks failed (database may still be starting)");
  }
  startMaintenanceTimer();
}
