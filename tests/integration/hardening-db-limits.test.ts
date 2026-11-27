// Must set limits BEFORE the pool is first created (the pool reads env lazily on first use).
process.env.DB_STATEMENT_TIMEOUT_MS = "600";
process.env.DB_CONNECT_TIMEOUT_MS = "400";

import { afterAll, describe, expect, it } from "vitest";
import { resetEnvCache } from "@/server/config";
import { closePool, pool, query, toDbAppError } from "@/server/db";

resetEnvCache();
afterAll(() => closePool());

describe("B. pathological queries and pool exhaustion fail fast with friendly errors", () => {
  it("a runaway query is cancelled by statement_timeout and mapped to a friendly busy error", async () => {
    const t0 = Date.now();
    const err = await query("SELECT pg_sleep(5)").then(() => null, (e) => e);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(err).toMatchObject({ code: "57014" });
    expect(toDbAppError(err)).toMatchObject({ code: "db_busy", message: expect.stringMatching(/too long/i) });
    expect((await query<{ v: number }>("SELECT 1 AS v")).rows[0].v).toBe(1); // the connection is healthy afterwards
  });

  it("when every connection is busy a new request times out quickly (no infinite hang)", async () => {
    const held = await Promise.all(Array.from({ length: 10 }, () => pool().connect()));
    try {
      const t0 = Date.now();
      const err = await query("SELECT 1").then(() => null, (e) => e);
      expect(Date.now() - t0).toBeLessThan(2500);
      expect(toDbAppError(err)).toMatchObject({ code: "db_busy" });
    } finally {
      held.forEach((c) => c.release());
    }
    expect((await query<{ v: number }>("SELECT 2 AS v")).rows[0].v).toBe(2);
  });
});
