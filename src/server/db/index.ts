import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import { env } from "@/server/config";
import { AppError, DB_UNAVAILABLE_MESSAGE } from "@/server/errors";
import { logger } from "@/server/log";
import { fixSurrogates, scrubJsonText } from "@/server/util/sanitize";

const globalForPool = globalThis as unknown as { __pwPool?: Pool };

export function pool(): Pool {
  if (!globalForPool.__pwPool) {
    const e = env();
    const p = new Pool({
      connectionString: e.DATABASE_URL,
      max: 10,
      idleTimeoutMillis: 30_000,
      // Pool exhaustion / unreachable DB fails fast with a friendly error instead of hanging every request.
      connectionTimeoutMillis: e.DB_CONNECT_TIMEOUT_MS,
      keepAlive: true,
      // A pathological query (or a stuck transaction) is cancelled by Postgres instead of wedging the app.
      ...(e.DB_STATEMENT_TIMEOUT_MS > 0 ? { statement_timeout: e.DB_STATEMENT_TIMEOUT_MS } : {}),
      idle_in_transaction_session_timeout: 120_000,
    });
    // A dropped connection (e.g. Postgres restart) must not crash the process; the pool reconnects lazily.
    p.on("error", (err) => logger().warn({ err: err.message }, "db idle client error (pool will reconnect)"));
    globalForPool.__pwPool = p;
  }
  return globalForPool.__pwPool;
}

// ------------------------------------------------------------------------------------------------ parameter hygiene
function scrubString(s: string): string {
  let out = s.includes("\u0000") ? s.replace(/\u0000/g, "") : s;
  out = fixSurrogates(out);
  // JSON text for jsonb columns: jsonb rejects the \u0000 escape and unpaired surrogate escapes.
  if (out.length > 1 && (out[0] === "{" || out[0] === "[") && (out.includes("\\u0000") || /\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(out))) out = scrubJsonText(out);
  return out;
}

/** Postgres text cannot contain NUL, and jsonb cannot contain \u0000 or lone surrogates: remove them at the last gate. */
export function scrubParams(params: unknown[] | undefined): unknown[] | undefined {
  if (!params) return params;
  return params.map((p) => (typeof p === "string" ? scrubString(p) : Array.isArray(p) ? p.map((x) => (typeof x === "string" ? scrubString(x) : x)) : p));
}

// ------------------------------------------------------------------------------------------------ error classification
export type DbErrorKind = "unavailable" | "busy" | "disk_full" | "timeout" | "deadlock" | "other";

/** Classifies a pg/driver error so callers and the HTTP layer can react (retry, friendly message). */
export function dbErrorKind(e: unknown): DbErrorKind {
  const err = e as { code?: string; message?: string };
  const code = err?.code ?? "";
  const msg = err?.message ?? "";
  if (code === "53100" || code === "53200" || /No space left on device|could not extend file/i.test(msg)) return "disk_full";
  if (code === "40P01" || code === "40001") return "deadlock";
  if (code === "57014") return "timeout";
  if (code === "53300" || /timeout exceeded when trying to connect|too many clients|remaining connection slots/i.test(msg)) return "busy";
  if (
    ["57P01", "57P02", "57P03", "08000", "08001", "08003", "08004", "08006", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN"].includes(code) ||
    /Connection terminated|terminating connection|database system is (starting up|shutting down|in recovery)|connection (refused|reset)|Client has encountered a connection error|server closed the connection/i.test(msg)
  ) {
    return "unavailable";
  }
  return "other";
}

/** A friendly AppError for infrastructure failures (db restart, pool exhaustion, disk full); null for ordinary errors. */
export function toDbAppError(e: unknown): AppError | null {
  if (e instanceof AppError) return null;
  switch (dbErrorKind(e)) {
    case "unavailable":
      return new AppError("db_unavailable", DB_UNAVAILABLE_MESSAGE);
    case "busy":
      return new AppError("db_busy", "The database is busy right now. Wait a few seconds and try again. Your data is safe.");
    case "disk_full":
      return new AppError("disk_full", "The database ran out of disk space. Free space outside your vault and retry. Do not remove Docker volumes or reset Docker; those actions can erase your data.");
    case "timeout":
      return new AppError("db_busy", "That operation took too long and was cancelled. Try again with a narrower request. Your data is safe.");
    default:
      return null;
  }
}

const isReadOnlySql = (text: string) => /^\s*(select|show|explain)\b/i.test(text) || (/^\s*with\b/i.test(text) && !/\b(insert|update|delete|merge)\b/i.test(text));
/** Errors raised before the statement could have reached/run on the server — safe to retry for ANY statement. */
const isConnectPhase = (e: unknown) => {
  const err = e as { code?: string; message?: string };
  return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "57P03", "57P02"].includes(err?.code ?? "") || /database system is (starting up|shutting down)|Connection terminated due to connection timeout/i.test(err?.message ?? "");
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------------------------------------ snapshot support
interface Snapshot {
  client: PoolClient;
  /** pg forbids overlapping queries on one client (deprecated, an error in pg 9): run them strictly one after another. */
  tail: Promise<unknown>;
}
const snapshotStore = new AsyncLocalStorage<Snapshot>();

/**
 * Runs `fn` with every `query/queryRows/queryOne` inside it bound to ONE read-only REPEATABLE READ transaction, so a
 * multi-query read (an export) sees a single consistent snapshot even while the app keeps writing.
 */
export async function withReadSnapshot<T>(fn: () => Promise<T>): Promise<T> {
  const client = await pool().connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const out = await snapshotStore.run({ client, tail: Promise.resolve() }, fn);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

// ------------------------------------------------------------------------------------------------ query helpers
export async function query<R extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<QueryResult<R>> {
  const safe = scrubParams(params) ?? [];
  const bound = snapshotStore.getStore();
  if (bound) {
    const run = bound.tail.then(() => bound.client.query<R>(text, safe));
    bound.tail = run.catch(() => undefined);
    return run;
  }
  const delays = [250, 800, 2000];
  for (let attempt = 0; ; attempt++) {
    try {
      return await pool().query<R>(text, safe);
    } catch (e) {
      const kind = dbErrorKind(e);
      const retryable = attempt < delays.length && ((kind === "unavailable" && (isConnectPhase(e) || isReadOnlySql(text))) || (kind === "deadlock" && isReadOnlySql(text)));
      if (!retryable) throw e;
      logger().warn({ attempt: attempt + 1, kind, err: (e as Error).message }, "db query failed; retrying");
      await sleep(delays[attempt]);
    }
  }
}

export async function queryRows<R extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<R[]> {
  return (await query<R>(text, params)).rows;
}

export async function queryOne<R extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<R | null> {
  return (await query<R>(text, params)).rows[0] ?? null;
}

function guardClient(client: PoolClient): PoolClient {
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "query") return (text: unknown, params?: unknown[], ...rest: unknown[]) => (target.query as (...a: unknown[]) => unknown)(text, scrubParams(params), ...rest);
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/**
 * Runs `fn` in a transaction. Deadlocks / serialization failures (40P01/40001) re-run the whole function (up to 3
 * attempts), so `fn` must be safe to re-execute (it is rolled back first).
 */
export async function tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const client = await pool().connect();
    try {
      await client.query("BEGIN");
      const out = await fn(guardClient(client));
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (dbErrorKind(e) === "deadlock" && attempt < 2) {
        logger().warn({ attempt: attempt + 1 }, "transaction deadlock/serialization failure; retrying");
        await sleep(50 + Math.random() * 150 * (attempt + 1));
        continue;
      }
      throw e;
    } finally {
      client.release();
    }
  }
}

/** pgvector text literal, e.g. `[0.1,0.2]` — pass as a parameter and cast with `$1::vector`. */
export function toVectorLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}

export function parseVector(text: string): number[] {
  return JSON.parse(text) as number[];
}

export async function closePool(): Promise<void> {
  if (globalForPool.__pwPool) {
    await globalForPool.__pwPool.end();
    globalForPool.__pwPool = undefined;
  }
}

export async function dbHealthy(): Promise<boolean> {
  try {
    await query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}
