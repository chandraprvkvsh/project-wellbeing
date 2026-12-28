import { Client } from "pg";

/**
 * Creates (if needed) and migrates an isolated test database so tests never touch the real `wellbeing` DB.
 * Name comes from PW_TEST_DB (default `wellbeing_test`) — parallel agents/CI jobs use distinct names.
 */
export default async function setup() {
  const name = process.env.PW_TEST_DB ?? "wellbeing_test";
  if (!/^wellbeing_test[a-z0-9_]*$/.test(name)) throw new Error(`PW_TEST_DB must match wellbeing_test*, got ${name}`);
  const admin = new Client({ connectionString: process.env.PW_ADMIN_DATABASE_URL ?? "postgres://wellbeing:wellbeing@localhost:5432/postgres" });
  await admin.connect();
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  process.env.DATABASE_URL = `postgres://wellbeing:wellbeing@${process.env.PW_TEST_DB_HOST ?? "localhost:5432"}/${name}`;
  process.env.MIGRATIONS_DIR = `${process.cwd()}/migrations`;
  const { runMigrations } = await import("../src/server/db/migrate");
  const { closePool } = await import("../src/server/db");
  await runMigrations(() => undefined);
  await closePool();
}
