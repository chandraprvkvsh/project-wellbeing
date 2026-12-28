import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetEnvCache } from "@/server/config";
import { closePool, query, queryOne, queryRows } from "@/server/db";
import { compatibleFacts, salientTokens } from "@/server/memory/dedupe";
import { createMemory, createMemoryDetailed, listMemories, listMemoryEvents, supersedeMemory } from "@/server/memory/store";
import { POST as supersedeRoute } from "@/app/api/memories/[id]/supersede/route";
import { POST as createRoute } from "@/app/api/memories/route";
import { resetPersonalData } from "../helpers/reset";

beforeAll(() => {
  process.env.OPENAI_API_KEY = ""; // offline: lexical matching only (the live test below covers embeddings)
  resetEnvCache();
});
beforeEach(() => resetPersonalData());
afterAll(() => closePool());

const all = () => listMemories({ status: "all" });
const live = async () => (await all()).filter((m) => m.status === "active" || m.status === "candidate");

describe("salient-token guard (what must never be merged)", () => {
  it("names, numbers and negation make two statements different facts", () => {
    expect(compatibleFacts("User lives in Lisbon.", "User lives in Berlin.")).toBe(false);
    expect(compatibleFacts("User has 5 months of savings.", "User has 8 months of savings.")).toBe(false);
    expect(compatibleFacts("User works at Acme.", "User no longer works at Acme.")).toBe(false);
    expect(compatibleFacts("User lives in Lisbon.", "The user lives in Lisbon")).toBe(true);
    expect([...salientTokens("User moved to Berlin in 2024 with 3 cats")].sort()).toEqual(["2024", "3", "berlin"]);
  });
});

describe("layer 1 — stating the same fact again reinforces instead of duplicating", () => {
  it("an exact repeat (case/punctuation/whitespace-insensitive) bumps the existing row and logs an event", async () => {
    const a = await createMemory({ content: "User lives in Lisbon.", importance: 0.5, confidence: 0.7, source: "conversation", status: "active" });
    const b = await createMemoryDetailed({ content: "  user LIVES in lisbon  ", importance: 0.5, confidence: 0.7, source: "conversation", status: "active" });
    expect(b.reinforced).toBe(true);
    expect(b.memory.id).toBe(a.id);
    expect(await live()).toHaveLength(1);
    expect(b.memory.importance).toBeGreaterThan(a.importance);
    expect(b.memory.confidence).toBeGreaterThan(a.confidence);
    expect(new Date(b.memory.lastObservedAt).getTime()).toBeGreaterThanOrEqual(new Date(a.lastObservedAt).getTime());
    const events = (await listMemoryEvents(a.id)).map((e) => e.eventType);
    expect(events).toContain("reinforced");
    // repeated reinforcement is capped at 1
    for (let i = 0; i < 30; i++) await createMemoryDetailed({ content: "User lives in Lisbon.", source: "conversation", status: "active" });
    const top = (await all())[0];
    expect(top.importance).toBeLessThanOrEqual(1);
    expect(top.confidence).toBeLessThanOrEqual(1);
    expect(await live()).toHaveLength(1);
  });

  it("the manual API treats a repeated fact the same way (200, same id)", async () => {
    const post = (content: string) => createRoute(new NextRequest("http://localhost/api/memories", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content }) }));
    const first = await (await post("User prefers deep work in the morning.")).json();
    const second = await (await post("user prefers deep work in the morning")).json();
    expect(second.id).toBe(first.id);
    expect(await live()).toHaveLength(1);
  });

  it("a candidate stated again as a plain confirmed fact is promoted, not duplicated", async () => {
    const cand = await createMemory({ content: "User is training for a marathon.", status: "candidate", source: "conversation", userConfirmed: false });
    const r = await createMemoryDetailed({ content: "User is training for a marathon.", status: "active", source: "manual", userConfirmed: true });
    expect(r.reinforced).toBe(true);
    expect(r.memory.id).toBe(cand.id);
    expect(r.memory.status).toBe("active");
    expect(r.memory.userConfirmed).toBe(true);
    expect(await live()).toHaveLength(1);
  });

  it("different facts are NOT merged: other city, other number, negation, other type", async () => {
    await createMemory({ content: "User lives in Lisbon.", domain: "identity" });
    await createMemory({ content: "User lives in Berlin.", domain: "identity" }); // different city ⇒ a different (conflicting) fact
    await createMemory({ content: "User has 5 months of savings." });
    await createMemory({ content: "User has 8 months of savings." });
    await createMemory({ content: "User works at Acme." });
    await createMemory({ content: "User no longer works at Acme." });
    await createMemory({ content: "User started a new project called Atlas.", type: "episodic" });
    await createMemory({ content: "User started a new project called Atlas", type: "semantic" }); // same words, different type ⇒ separate (exact-text equality still merges: see below)
    const texts = (await live()).map((m) => m.content);
    expect(texts).toEqual(expect.arrayContaining(["User lives in Lisbon.", "User lives in Berlin.", "User has 5 months of savings.", "User has 8 months of savings.", "User works at Acme.", "User no longer works at Acme."]));
    expect(texts.length).toBeGreaterThanOrEqual(7);
  });

  it("near-duplicate wording (no embeddings) merges only above the strict lexical bar", async () => {
    const a = await createMemory({ content: "User prefers to do deep work in the morning hours." });
    const same = await createMemoryDetailed({ content: "User prefers to do deep work in the morning hours today." });
    expect(same.reinforced).toBe(true);
    expect(same.memory.id).toBe(a.id);
    const different = await createMemoryDetailed({ content: "User prefers to do deep work in the evening hours." });
    expect(different.reinforced).toBe(false); // morning vs evening is a different preference
  });

  it("8 concurrent identical creates still collapse to one live row", async () => {
    const out = await Promise.all(Array.from({ length: 8 }, () => createMemoryDetailed({ content: "User drinks green tea every morning.", source: "conversation", status: "active" })));
    expect(new Set(out.map((o) => o.memory.id)).size).toBe(1);
    expect(await live()).toHaveLength(1);
  });
});

describe("layer 2 — a correction supersedes ALL active copies of the old fact", () => {
  /** Inserts copies that bypass layer 1 (different punctuation ⇒ the md5 unique index allows them), like pre-fix data. */
  const seedCopies = async () => {
    const ids: string[] = [];
    for (const c of ["User lives in Lisbon.", "User lives in Lisbon", "user lives in lisbon!"]) {
      const r = await queryOne<{ id: string }>("INSERT INTO memories (type, kind, domain, content, status, user_confirmed, confidence) VALUES ('semantic','FACT','identity',$1,'active',true,0.9) RETURNING id", [c]);
      ids.push(r!.id);
    }
    await query("INSERT INTO memories (type, kind, domain, content, status, user_confirmed) VALUES ('semantic','FACT','career','User is a teacher.','active',true)"); // unrelated bystander
    return ids;
  };

  it("supersedeMemory retires every copy, all pointing at ONE active replacement; bystanders untouched", async () => {
    const [first, ...others] = await seedCopies();
    const res = await supersedeMemory(first, "User lives in Berlin.");
    expect(res.alsoSuperseded).toHaveLength(2);
    const rows = await all();
    const lisbon = rows.filter((m) => /lisbon/i.test(m.content));
    expect(lisbon).toHaveLength(3);
    expect(lisbon.every((m) => m.status === "superseded")).toBe(true);
    expect(lisbon.every((m) => m.supersededBy === res.new.id)).toBe(true);
    expect(rows.filter((m) => /berlin/i.test(m.content) && m.status === "active")).toHaveLength(1);
    expect(rows.find((m) => m.content === "User is a teacher.")!.status).toBe("active");
    for (const id of others) expect((await listMemoryEvents(id)).map((e) => e.eventType)).toContain("superseded");
    // no embeddings are left for the retired copies
    expect(await queryRows("SELECT 1 FROM embeddings WHERE owner_type = 'memory' AND owner_id = ANY($1::uuid[])", [[first, ...others]])).toHaveLength(0);
  });

  it("the manual supersede endpoint behaves the same", async () => {
    const [first] = await seedCopies();
    const res = await supersedeRoute(new NextRequest(`http://localhost/api/memories/${first}/supersede`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "User lives in Berlin." }) }), { params: Promise.resolve({ id: first }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.alsoSuperseded).toHaveLength(2);
    expect((await live()).filter((m) => /lisbon/i.test(m.content))).toHaveLength(0);
  });

  it("concurrent corrections: still exactly one wins and exactly one replacement is active", async () => {
    const [first] = await seedCopies();
    const out = await Promise.allSettled([1, 2, 3, 4].map((i) => supersedeMemory(first, `User lives in Berlin (${i}).`)));
    expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const rows = await all();
    expect(rows.filter((m) => /berlin/i.test(m.content) && m.status === "active")).toHaveLength(1);
    expect(rows.filter((m) => /lisbon/i.test(m.content) && m.status === "active")).toHaveLength(0);
  });

  it("includeDuplicates:false retires only the named memory", async () => {
    const [first] = await seedCopies();
    await supersedeMemory(first, "User lives in Berlin.", { includeDuplicates: false });
    expect((await live()).filter((m) => /lisbon/i.test(m.content))).toHaveLength(2);
  });

  it("superseded_by chains stay acyclic after several corrections", async () => {
    const [first] = await seedCopies();
    const a = (await supersedeMemory(first, "User lives in Berlin.")).new;
    const b = (await supersedeMemory(a.id, "User lives in Hamburg.")).new;
    const rows = new Map((await all()).map((m) => [m.id, m]));
    for (const start of rows.values()) {
      const seen = new Set<string>();
      let cur = start;
      while (cur.supersededBy) {
        expect(seen.has(cur.id)).toBe(false);
        seen.add(cur.id);
        cur = rows.get(cur.supersededBy)!;
      }
      if (start.status === "superseded") expect(cur.id).toBe(b.id);
    }
    expect((await live()).filter((m) => /lisbon|berlin/i.test(m.content))).toHaveLength(0);
  });
});

describe("layer 2 — a correction also retires copies that merely add detail to the same old fact", () => {
  it("'lives in Lisbon' + 'lives in Lisbon, Portugal' are both superseded by a move to Berlin; unrelated facts survive", async () => {
    const a = await createMemory({ content: "User lives in Lisbon.", domain: "identity" });
    await createMemory({ content: "User lives in Lisbon, Portugal.", domain: "identity" }); // different salient tokens ⇒ separate row (not an exact duplicate)
    await createMemory({ content: "User lives with two cats and a dog.", domain: "identity" }); // different fact
    await createMemory({ content: "User has been in Lisbon since 2019.", domain: "identity" }); // different fact (a date): must survive
    expect(await live()).toHaveLength(4);
    const res = await supersedeMemory(a.id, "User lives in Berlin.");
    expect(res.alsoSuperseded.map((m) => m.content)).toEqual(["User lives in Lisbon, Portugal."]);
    const left = (await live()).map((m) => m.content).sort();
    expect(left).toEqual(["User has been in Lisbon since 2019.", "User lives in Berlin.", "User lives with two cats and a dog."].sort());
  });
});

describe("regression (E2E 'correction in chat'): the replacement text already exists as a candidate (e.g. proposed by save_memory)", () => {
  it("supersede reuses the existing live row as the replacement instead of colliding with the unique index — the old fact does not survive", async () => {
    const pottery = await createMemory({ content: "User's favourite hobby is pottery.", domain: "identity", source: "tool", status: "active" });
    // the chat model's save_memory tool already proposed the corrected fact (a live candidate with the same text)
    const cand = await createMemory({ content: "User's favourite hobby is rock climbing.", domain: "identity", source: "tool", status: "candidate", userConfirmed: false });
    const res = await supersedeMemory(pottery.id, "User's favourite hobby is rock climbing.", { source: "conversation", userConfirmed: false });
    expect(res.old.status).toBe("superseded");
    expect(res.new.id).toBe(cand.id); // the existing row IS the replacement…
    expect(res.new.status).toBe("active"); // …promoted to active
    expect(res.old.supersededBy).toBe(cand.id);
    const rows = await all();
    expect(rows.filter((m) => m.status === "active")).toHaveLength(1);
    expect(rows.filter((m) => /pottery/i.test(m.content) && ["active", "candidate"].includes(m.status))).toHaveLength(0);
  });

  it("an identical ACTIVE replacement also works (no unique violation, no second row)", async () => {
    const old = await createMemory({ content: "User's favourite hobby is pottery." });
    const already = await createMemory({ content: "User's favourite hobby is rock climbing." });
    const res = await supersedeMemory(old.id, "user's favourite hobby is rock climbing");
    expect(res.new.id).toBe(already.id);
    expect((await live()).map((m) => m.content)).toEqual(["User's favourite hobby is rock climbing."]);
  });
});
