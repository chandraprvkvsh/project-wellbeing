import { pool } from "@/server/db";

/**
 * Cross-process locks (Postgres advisory locks). In-memory flags are NOT enough: in a production Next build the watcher (instrumentation), the
 * API routes and the CLI do not share module instances, so "is a scan/ingest already running?" must be answered by the database.
 *
 * Session-level lock on a dedicated pooled connection (released with the connection if the process dies, so a crash never leaves a stale lock).
 * Returns a release function, or null when someone else holds the lock.
 */
export async function tryAdvisoryLock(key: string): Promise<null | (() => Promise<void>)> {
  const client = await pool().connect();
  try {
    const r = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [key]);
    if (!r.rows[0].ok) {
      client.release();
      return null;
    }
  } catch (e) {
    client.release();
    throw e;
  }
  let done = false;
  return async () => {
    if (done) return;
    done = true;
    try {
      await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);
      client.release();
    } catch {
      client.release(true); // connection is suspect: drop it (the session lock goes with it)
    }
  };
}

export const SCAN_LOCK = "kb:folder-scan";
export const sourceLockKey = (sourceId: string) => `kb:ingest:${sourceId}`;
