import { Client } from "pg";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetEnvCache } from "@/server/config";
import { closePool, query, queryRows } from "@/server/db";
import { runMigrations, runMigrationsWithRetry } from "@/server/db/migrate";

const ADMIN = "postgres://wellbeing:wellbeing@localhost:5432/postgres";
const SCRATCH = "wellbeing_test_hard_mig";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-migs-"));
const saved = { url: process.env.DATABASE_URL, migs: process.env.MIGRATIONS_DIR };

async function admin(sql: string) {
  const c = new Client({ connectionString: ADMIN });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}
async function useScratch() {
  await closePool();
  process.env.DATABASE_URL = `postgres://wellbeing:wellbeing@localhost:5432/${SCRATCH}`;
  process.env.MIGRATIONS_DIR = dir;
  resetEnvCache();
}

beforeAll(async () => {
  await admin(`DROP DATABASE IF EXISTS ${SCRATCH}`);
  await admin(`CREATE DATABASE ${SCRATCH}`);
});
afterAll(async () => {
  await closePool();
  process.env.DATABASE_URL = saved.url;
  process.env.MIGRATIONS_DIR = saved.migs;
  resetEnvCache();
  await admin(`DROP DATABASE IF EXISTS ${SCRATCH}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("K. startup: database not ready", () => {
  it("retries transient failures and succeeds once the database answers", async () => {
    let calls = 0;
    const logs: string[] = [];
    const out = await runMigrationsWithRetry({
      attempts: 5,
      delayMs: 5,
      log: (m) => logs.push(m),
      run: async () => {
        if (++calls < 3) throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
        return ["001.sql"];
      },
    });
    expect(out).toEqual(["001.sql"]);
    expect(calls).toBe(3);
    expect(logs.filter((l) => /retrying/.test(l))).toHaveLength(2);
  });

  it("gives up with the real error after the configured attempts", async () => {
    let calls = 0;
    await expect(runMigrationsWithRetry({ attempts: 3, delayMs: 1, log: () => undefined, run: async () => { calls++; throw new Error("still down"); } })).rejects.toThrow("still down");
    expect(calls).toBe(3);
  });

  it("an unreachable database fails (after retries) instead of hanging", async () => {
    await closePool();
    process.env.DATABASE_URL = "postgres://wellbeing:wellbeing@127.0.0.1:1/nope"; // nothing listens on port 1
    resetEnvCache();
    await expect(runMigrationsWithRetry({ attempts: 2, delayMs: 5, log: () => undefined })).rejects.toBeDefined();
    await closePool();
  }, 30_000);
});

describe("B. migrations that fail halfway", () => {
  it("applies the good one, rolls back the bad one completely, records only what succeeded, and resumes after the fix", async () => {
    await useScratch();
    fs.writeFileSync(path.join(dir, "001_ok.sql"), "CREATE TABLE t_one (id int);");
    fs.writeFileSync(path.join(dir, "002_bad.sql"), "CREATE TABLE t_two (id int); SELECT 1/0; CREATE TABLE t_three (id int);");
    await expect(runMigrations(() => undefined)).rejects.toThrow(/002_bad\.sql failed/);
    const applied = (await queryRows<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name")).map((r) => r.name);
    expect(applied).toEqual(["001_ok.sql"]);
    const tables = (await queryRows<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 't\\_%'")).map((r) => r.tablename);
    expect(tables).toEqual(["t_one"]); // t_two (created before the error) was rolled back with its migration

    fs.writeFileSync(path.join(dir, "002_bad.sql"), "CREATE TABLE t_two (id int);");
    expect(await runMigrations(() => undefined)).toEqual(["002_bad.sql"]);
    expect(await runMigrations(() => undefined)).toEqual([]); // idempotent
  });

  it("two processes starting at once (web + a CLI) apply each migration exactly once", async () => {
    await useScratch();
    await closePool();
    await admin(`DROP DATABASE ${SCRATCH}`);
    await admin(`CREATE DATABASE ${SCRATCH}`);
    await useScratch();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "001_race.sql"), "CREATE TABLE race_table (id int);"); // NOT idempotent: a double apply would throw
    const [a, b] = await Promise.all([runMigrations(() => undefined), runMigrations(() => undefined)]);
    expect([...a, ...b]).toEqual(["001_race.sql"]);
    expect((await query<{ n: string }>("SELECT count(*)::text AS n FROM schema_migrations")).rows[0].n).toBe("1");
  });
});
