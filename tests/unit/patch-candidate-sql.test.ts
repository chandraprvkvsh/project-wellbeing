import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { sql: string; params: unknown[] }[] = [];
vi.mock("@/server/db", () => ({
  query: vi.fn(),
  queryRows: vi.fn(),
  queryOne: vi.fn(async (sql: string, params: unknown[]) => {
    calls.push({ sql, params });
    return null; // not found: the test only inspects the SQL that was built
  }),
}));

import { patchCandidate } from "@/server/context/extraction";

const assignments = (sql: string) => (sql.match(/SET (.*) WHERE/s)?.[1] ?? "").split(",").map((s) => s.trim().split(" = ")[0]);

describe("patchCandidate builds valid SQL", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it.each([
    ["statement and approved", { statement: "I run three times a week.", status: "approved" as const }],
    ["statement and rejected", { statement: "I run three times a week.", status: "rejected" as const }],
    ["statement and pending", { statement: "I run three times a week.", status: "pending" as const }],
    ["statement only", { statement: "I run three times a week." }],
    ["status only", { status: "approved" as const }],
  ])("assigns each column once: %s", async (_name, patch) => {
    await expect(patchCandidate("c1", patch)).rejects.toThrow(/not found/i);
    const cols = assignments(calls[0].sql);
    expect(new Set(cols).size, `columns assigned: ${cols.join(", ")}`).toBe(cols.length);
  });

  it("an explicit status decides user_confirmed; a bare edit confirms", async () => {
    await patchCandidate("c1", { statement: "x y z", status: "rejected" }).catch(() => undefined);
    expect(calls[0].sql).toMatch(/user_confirmed = false/);
    await patchCandidate("c1", { statement: "x y z" }).catch(() => undefined);
    expect(calls[1].sql).toMatch(/user_confirmed = true/);
  });
});
