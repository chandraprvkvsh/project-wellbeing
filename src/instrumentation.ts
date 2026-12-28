/** Next.js server hook: resumes interrupted ingestion jobs and retries failed embeddings in the background. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { env } = await import("@/server/config");
  if (env().AI_PROVIDER !== "openai") {
    const { registerMaintenance } = await import("@/server/maintenance");
    await registerMaintenance();
    return;
  }
  const g = globalThis as unknown as { __pwIngestTimer?: NodeJS.Timeout };
  if (g.__pwIngestTimer) return; // guard against HMR / double registration
  const { processIngestionQueue, recoverInterruptedJobs } = await import("@/server/rag/ingest");
  const { logger } = await import("@/server/log");
  const tick = async () => {
    try {
      const n = await processIngestionQueue();
      if (n) logger().info({ jobs: n }, "ingestion queue processed");
      // soft-deleted sources are removed for good after the undo window, even when folder watching is switched off
      const { purgeSoftDeleted } = await import("@/server/rag/sources");
      const purged = await purgeSoftDeleted(60);
      if (purged) logger().info({ purged }, "removed deleted knowledge sources");
    } catch (e) {
      logger().warn({ err: (e as Error).message }, "ingestion queue tick failed");
    }
  };
  try {
    const recovered = await recoverInterruptedJobs();
    if (recovered) logger().info({ recovered }, "resumed interrupted ingestion jobs");
  } catch {
    /* database may still be starting; the timer will retry */
  }
  g.__pwIngestTimer = setInterval(tick, 60_000);
  g.__pwIngestTimer.unref?.();
  setTimeout(tick, 15_000).unref?.();
  // Live knowledge updates: poll knowledge/sources (docker bind mounts give no file events) and index new/changed books.
  // Leader-guarded by a Postgres advisory lock; KNOWLEDGE_WATCH=false switches it off.
  try {
    const { startWatcher } = await import("@/server/rag/watcher");
    startWatcher();
  } catch (e) {
    logger().warn({ err: (e as Error).message }, "knowledge watcher could not start");
  }
  // Housekeeping: startup checks + low-frequency pruning of logs/caches (never user content). Idempotent.
  try {
    const { registerMaintenance } = await import("@/server/maintenance");
    await registerMaintenance();
  } catch (e) {
    logger().warn({ err: (e as Error).message }, "maintenance could not start");
  }
}
