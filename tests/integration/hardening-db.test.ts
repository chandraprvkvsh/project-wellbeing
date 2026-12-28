import { Client } from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, pool, query, queryOne, queryRows, toDbAppError, tx, withReadSnapshot } from "@/server/db";
import { LOCAL_USER_ID } from "@/server/config";
import { addMessage, createConversation, deleteConversation, getMessages, updateConversation } from "@/server/conversations";
import { createMemory, deleteMemory, getMemory, listMemories, supersedeMemory } from "@/server/memory/store";
import { getContextDoc, listContextVersions, saveContextDoc } from "@/server/context/docs";
import { resetPersonalData } from "../helpers/reset";

afterAll(() => closePool());
beforeEach(() => resetPersonalData());

const dbName = () => new URL(process.env.DATABASE_URL!).pathname.slice(1);
/** Kills every backend of the test database except the caller (simulates a Postgres restart / crash). */
async function killBackends(): Promise<number> {
  const admin = new Client({ connectionString: "postgres://wellbeing:wellbeing@localhost:5432/postgres" });
  await admin.connect();
  try {
    const r = await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [dbName()]);
    return r.rowCount ?? 0;
  } finally {
    await admin.end();
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("D. text that Postgres would reject is cleaned at the last gate", () => {
  it("NUL bytes, control characters and lone surrogates never fail a write (text and jsonb)", async () => {
    const conv = await createConversation("Ti\u0000tle \uD800 with\u0007 junk");
    expect(conv.title).toBe("Title � with junk");
    const msg = await addMessage({ conversationId: conv.id, role: "user", content: "hello\u0000 world\uD800\u0001", metadata: { error: { code: "x", message: "bad\u0000 meta" } } });
    expect(msg.content).toBe("hello world�");
    expect(msg.metadata.error?.message).toBe("bad meta");
    // raw SQL with a poisoned JSON parameter also works: the DB layer scrubs params
    await query("INSERT INTO preferences (user_id, key, value) VALUES ($1, 'poison', $2::jsonb) ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value", [LOCAL_USER_ID, JSON.stringify({ a: "x\u0000y", b: "\uDC00z" })]);
    const row = await queryOne<{ value: { a: string; b: string } }>("SELECT value FROM preferences WHERE key = 'poison'");
    expect(row!.value.a).toBe("xy");
    expect(row!.value.b).toBe("�z");
  });

  it("titles with markup, quotes and SQL-ish text are stored verbatim as plain text (rendered escaped by the UI)", async () => {
    const nasty = `<img src=x onerror=alert(1)> '); DROP TABLE conversations;-- ${"x".repeat(400)}`;
    const conv = await createConversation(nasty);
    expect(conv.title.startsWith("<img src=x onerror=alert(1)> '); DROP TABLE conversations;--")).toBe(true);
    expect(conv.title.length).toBeLessThanOrEqual(200);
    const renamed = await updateConversation(conv.id, { title: "  \n  " });
    expect(renamed.title).toBe("Untitled");
    expect((await queryRows("SELECT 1 FROM conversations WHERE id = $1", [conv.id])).length).toBe(1);
  });
});

describe("B. database restart / dropped connections", () => {
  it("the pool replaces dead connections: queries work again right after every backend was killed", async () => {
    await query("SELECT 1");
    expect(await killBackends()).toBeGreaterThan(0);
    await sleep(100);
    expect((await query<{ v: number }>("SELECT 1 AS v")).rows[0].v).toBe(1);
    expect((await queryRows("SELECT count(*)::int AS n FROM conversations"))[0]).toBeDefined();
  });

  it("a SELECT killed mid-flight is retried transparently", async () => {
    const pending = query<{ v: number }>("SELECT pg_sleep(1.5), 7 AS v");
    await sleep(300);
    await killBackends();
    expect((await pending).rows[0].v).toBe(7);
  });

  it("a WRITE killed mid-flight is NOT silently repeated: it fails with a friendly db_unavailable and nothing is stored", async () => {
    // attach the rejection handler immediately (the kill rejects the promise before we would otherwise await it)
    const outcome = query("INSERT INTO preferences (user_id, key, value) SELECT $1, 'killed.write', '1'::jsonb FROM (SELECT pg_sleep(1.5)) s", [LOCAL_USER_ID]).then(() => null, (e) => e);
    await sleep(300);
    await killBackends();
    const err = await outcome;
    expect(err).not.toBeNull();
    expect(toDbAppError(err)).toMatchObject({ code: "db_unavailable" });
    expect(await queryOne("SELECT 1 FROM preferences WHERE key = 'killed.write'")).toBeNull();
  });

  it("deadlocks are retried automatically (real deadlock between two transactions)", async () => {
    await query("INSERT INTO preferences (user_id, key, value) VALUES ($1,'dl.a','0'::jsonb), ($1,'dl.b','0'::jsonb) ON CONFLICT DO NOTHING", [LOCAL_USER_ID]);
    let attemptsA = 0;
    let attemptsB = 0;
    await Promise.all([
      tx(async (c) => {
        attemptsA++;
        await c.query("UPDATE preferences SET value = '1'::jsonb WHERE key = 'dl.a'");
        await sleep(400);
        await c.query("UPDATE preferences SET value = '1'::jsonb WHERE key = 'dl.b'");
      }),
      tx(async (c) => {
        attemptsB++;
        await c.query("UPDATE preferences SET value = '2'::jsonb WHERE key = 'dl.b'");
        await sleep(400);
        await c.query("UPDATE preferences SET value = '2'::jsonb WHERE key = 'dl.a'");
      }),
    ]);
    expect(attemptsA + attemptsB).toBeGreaterThanOrEqual(3); // one of them was rolled back by Postgres and re-run
  }, 30_000);

  it("tx() re-runs on serialization failure and rolls back a failed attempt completely", async () => {
    let n = 0;
    const out = await tx(async (c) => {
      n++;
      await c.query("INSERT INTO preferences (user_id, key, value) VALUES ($1, 'tx.retry', $2::jsonb) ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value", [LOCAL_USER_ID, JSON.stringify({ n })]);
      if (n === 1) throw Object.assign(new Error("could not serialize access"), { code: "40001" });
      return n;
    });
    expect(out).toBe(2);
    expect((await queryOne<{ value: { n: number } }>("SELECT value FROM preferences WHERE key = 'tx.retry'"))!.value.n).toBe(2);
  });

  it("withReadSnapshot gives a consistent view while other connections keep writing", async () => {
    await createConversation("one");
    const seen = await withReadSnapshot(async () => {
      const a = (await query<{ n: string }>("SELECT count(*)::text AS n FROM conversations")).rows[0].n;
      // a write from a DIFFERENT connection (pool directly: query() inside the snapshot is bound to the snapshot) ⇒ invisible inside
      await pool().query("INSERT INTO conversations (title) VALUES ('written during the snapshot')");
      const b = (await query<{ n: string }>("SELECT count(*)::text AS n FROM conversations")).rows[0].n;
      const pidA = (await query<{ p: number }>("SELECT pg_backend_pid() AS p")).rows[0].p;
      const pidB = (await query<{ p: number }>("SELECT pg_backend_pid() AS p")).rows[0].p;
      return { a, b, same: pidA === pidB };
    });
    expect(seen.a).toBe(seen.b);
    expect(seen.same).toBe(true);
    expect((await query<{ n: string }>("SELECT count(*)::text AS n FROM conversations")).rows[0].n).toBe(String(Number(seen.a) + 1));
    await expect(withReadSnapshot(() => query("INSERT INTO preferences (user_id, key, value) VALUES ($1,'ro','1'::jsonb)", [LOCAL_USER_ID]))).rejects.toThrow(/read-only/i);
  });
});

describe("C. races produce one winner, never duplicates", () => {
  it("8 concurrent identical memory creates → exactly one live row, all callers get the same id", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => createMemory({ content: "User prefers deep work in the morning.", source: "tool", status: "candidate" })));
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    const live = await listMemories({ status: "all", q: "deep work in the morning" });
    expect(live).toHaveLength(1);
  });

  it("identical text differing only in case/whitespace is the same memory", async () => {
    const a = await createMemory({ content: "User lives in Lisbon." });
    const b = await createMemory({ content: "  user LIVES in lisbon.  " });
    expect(b.id).toBe(a.id);
  });

  it("5 concurrent corrections of one memory: exactly one succeeds and exactly one replacement is active", async () => {
    const old = await createMemory({ content: "User lives in Lisbon." });
    const out = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => supersedeMemory(old.id, `User lives in Berlin (${i}).`)));
    expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(out.filter((o) => o.status === "rejected").every((o) => (o as PromiseRejectedResult).reason.code === "conflict")).toBe(true);
    const all = await listMemories({ status: "all" });
    expect(all.filter((m) => m.status === "active")).toHaveLength(1);
    expect(all.filter((m) => m.status === "superseded")).toHaveLength(1);
  });

  it("superseding with text identical to the old memory does not trip the uniqueness index", async () => {
    const old = await createMemory({ content: "User lives in Lisbon." });
    const r = await supersedeMemory(old.id, "User lives in Lisbon.");
    expect(r.new.status).toBe("active");
    expect(r.old.status).toBe("superseded");
  });

  it("8 simultaneous saves of one context document: unique consecutive versions, no duplicate sections", async () => {
    const before = (await getContextDoc("career")).version;
    const texts = Array.from({ length: 8 }, (_, i) => `# Career\n\n## Goal ${i}\nBuild a company number ${i} — ${"detail ".repeat(5)}\n\n## Notes\nSection two of ${i}\n`);
    await Promise.all(texts.map((t, i) => saveContextDoc("career", t, { source: "manual", changeSummary: `race ${i}` })));
    const versions = (await listContextVersions("career")).map((v) => v.version).sort((a, b) => a - b);
    expect(new Set(versions).size).toBe(versions.length);
    expect(versions.at(-1)).toBe(before + 8);
    expect(versions.slice(-8)).toEqual(Array.from({ length: 8 }, (_, i) => before + i + 1));
    // the indexed sections belong to exactly ONE document text (the final one) and are not duplicated
    const doc = await getContextDoc("career");
    const dup = await queryRows("SELECT position, count(*) FROM context_sections cs JOIN life_context_documents d ON d.id = cs.document_id WHERE d.domain = 'career' GROUP BY position HAVING count(*) > 1");
    expect(dup).toHaveLength(0);
    const sections = await queryRows<{ content: string }>("SELECT cs.content FROM context_sections cs JOIN life_context_documents d ON d.id = cs.document_id WHERE d.domain = 'career' ORDER BY position");
    expect(sections.length).toBeGreaterThan(0);
    const i = Number(/Goal (\d)/.exec(doc.content)![1]);
    expect(sections.some((s) => s.content.includes(`number ${i}`))).toBe(true);
    expect(sections.every((s) => !/number [0-9]/.test(s.content) || s.content.includes(`number ${i}`))).toBe(true);
  }, 60_000);
});

describe("B. cascades, orphans and what deletion must NOT undo", () => {
  it("deleting a conversation keeps memories that came from it (source cleared), and removes logs + summary vectors", async () => {
    const conv = await createConversation("source chat");
    const m = await addMessage({ conversationId: conv.id, role: "user", content: "I am moving to Berlin" });
    const mem = await createMemory({ content: "User is moving to Berlin.", sourceConversationId: conv.id, sourceMessageId: m.id, source: "conversation" });
    const sum = await queryOne<{ id: string }>("INSERT INTO conversation_summaries (conversation_id, kind, content) VALUES ($1,'conversation','Talked about moving') RETURNING id", [conv.id]);
    const vec = `[${Array.from({ length: 1536 }, () => 0.01).join(",")}]`;
    await query("INSERT INTO embeddings (owner_type, owner_id, content_hash, model, embedding) VALUES ('conversation_summary', $1, 'h', 'm', $2::vector)", [sum!.id, vec]);
    await query("INSERT INTO retrieval_logs (conversation_id, query) VALUES ($1, 'q')", [conv.id]);
    await query("INSERT INTO tool_calls (conversation_id, tool_name) VALUES ($1, 't')", [conv.id]);

    await deleteConversation(conv.id);
    const kept = await getMemory(mem.id);
    expect(kept.status).toBe("active");
    expect(kept.sourceConversationId).toBeNull();
    expect(await queryRows("SELECT 1 FROM embeddings WHERE owner_id = $1", [sum!.id])).toHaveLength(0);
    expect(await queryRows("SELECT 1 FROM retrieval_logs WHERE conversation_id = $1", [conv.id])).toHaveLength(0);
    expect(await queryRows("SELECT 1 FROM tool_calls WHERE conversation_id = $1", [conv.id])).toHaveLength(0);
    expect(await getMessages(conv.id)).toHaveLength(0);
  });

  it("deleting a superseded memory does not resurrect it; deleting the replacement leaves the old one superseded", async () => {
    const a = await createMemory({ content: "User works at Acme." });
    const { new: b } = await supersedeMemory(a.id, "User works at Globex.");
    await deleteMemory(a.id);
    expect((await listMemories({ status: "all" })).map((m) => [m.content, m.status])).toEqual([["User works at Globex.", "active"]]);

    const c = await createMemory({ content: "User drives a red car." });
    const { new: d } = await supersedeMemory(c.id, "User drives a blue car.");
    await deleteMemory(d.id);
    const left = await getMemory(c.id);
    expect(left.status).toBe("superseded");
    expect(left.supersededBy).toBeNull(); // the pointer is cleared, the old fact is NOT reactivated
    expect(b.status).toBe("active");
  });

  it("supersession chains never loop and cannot re-supersede a retired memory", async () => {
    const a = await createMemory({ content: "Fact version one." });
    const b = (await supersedeMemory(a.id, "Fact version two.")).new;
    const c = (await supersedeMemory(b.id, "Fact version three.")).new;
    await expect(supersedeMemory(a.id, "Fact version four.")).rejects.toMatchObject({ code: "conflict" });
    const chain = new Map((await listMemories({ status: "all" })).map((m) => [m.id, m]));
    let cur = chain.get(a.id)!;
    const seen = new Set<string>();
    while (cur.supersededBy) {
      expect(seen.has(cur.id)).toBe(false);
      seen.add(cur.id);
      cur = chain.get(cur.supersededBy)!;
    }
    expect(cur.id).toBe(c.id);
    expect(cur.status).toBe("active");
  });
});

describe("pool basics", () => {
  it("never leaks connections after errors", async () => {
    for (let i = 0; i < 30; i++) await query("SELECT * FROM table_that_does_not_exist").catch(() => undefined);
    for (let i = 0; i < 5; i++) await tx(async () => { throw new Error("boom"); }).catch(() => undefined);
    const p = pool();
    expect(p.waitingCount).toBe(0);
    expect(p.totalCount - p.idleCount).toBe(0);
  });
});
