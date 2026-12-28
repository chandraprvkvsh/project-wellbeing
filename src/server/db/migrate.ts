import fs from "node:fs";
import path from "node:path";
import { env } from "@/server/config";
import { pool } from "@/server/db";

/** Applies `migrations/*.sql` in filename order, each in its own transaction, guarded by an advisory lock. */
export async function runMigrations(log: (msg: string) => void = console.log): Promise<string[]> {
  const dir = env().MIGRATIONS_DIR;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const client = await pool().connect();
  const applied: string[] = [];
  try {
    // Index builds on a big corpus can exceed the app's per-statement timeout; migrations run without one.
    await client.query("SET statement_timeout = 0");
    await client.query("SELECT pg_advisory_lock(727274)");
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(path.join(dir, file), "utf8");
      log(`[migrate] applying ${file}`);
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        applied.push(file);
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error(`Migration ${file} failed: ${(e as Error).message}`);
      }
    }
    log(`[migrate] up to date (${applied.length} applied, ${done.size} already present)`);
  } finally {
    await client.query("SELECT pg_advisory_unlock(727274)").catch(() => undefined);
    client.release();
  }
  return applied;
}

/**
 * Startup helper: Postgres may accept connections a moment after its healthcheck passes (or still be starting after a
 * crash/restart). Retries transient connection failures with a fixed delay before giving up.
 */
export async function runMigrationsWithRetry(opts: { attempts?: number; delayMs?: number; log?: (msg: string) => void; run?: () => Promise<string[]> } = {}): Promise<string[]> {
  const { attempts = 10, delayMs = 2000, log = console.log, run = () => runMigrations(log) } = opts;
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (e) {
      if (attempt >= attempts) throw e;
      log(`[migrate] attempt ${attempt}/${attempts} failed (${(e as Error).message}); retrying in ${Math.round(delayMs / 1000)}s…`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}
