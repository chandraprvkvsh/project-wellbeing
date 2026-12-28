import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, queryRows } from "@/server/db";
import {
  confirmMemory,
  createMemory,
  deleteMemory,
  getMemory,
  listMemories,
  listMemoryEvents,
  rejectMemory,
  reindexMemories,
  retrieveMemories,
  setMemoryStatus,
  supersedeMemory,
  updateMemory,
} from "@/server/memory";
import { resetPersonalData } from "../helpers/reset";

beforeAll(resetPersonalData);
afterAll(() => closePool());

describe("memory lifecycle", () => {
  let jobId = "";
  it("creates, embeds and lists memories", async () => {
    const m = await createMemory({ content: "User works as a primary-school teacher in Leeds.", kind: "FACT", domain: "career", importance: 0.8 });
    jobId = m.id;
    expect(m).toMatchObject({ status: "active", userConfirmed: true, type: "semantic" });
    await createMemory({ content: "User is training for a 10k fun run in April.", kind: "GOAL", domain: "fitness" });
    await createMemory({ content: "User went on a weekend trip with their partner to plan holiday dates.", type: "episodic", kind: "FACT", domain: "family", occurredAt: new Date().toISOString() });
    const e = await queryRows<{ n: string }>("SELECT count(*) AS n FROM embeddings WHERE owner_type='memory'");
    expect(Number(e[0].n)).toBe(3);
    expect((await listMemories()).length).toBe(3);
    expect((await listMemories({ q: "fun run" })).length).toBe(1);
    expect((await listMemories({ type: "episodic" })).length).toBe(1);
  });

  it("retrieves relevant memories only (hybrid), with MEMORY evidence", async () => {
    const r = await retrieveMemories({ query: "What do I do for a living?", limit: 3 });
    expect(r[0].type).toBe("MEMORY");
    expect(r[0].content).toContain("teacher");
    expect(r[0].label).toBe("");
    const none = await retrieveMemories({ query: "What is the boiling point of water at altitude?", limit: 3 });
    expect(none.length).toBe(0);
    const fit = await retrieveMemories({ query: "my running plans", limit: 3, domains: ["fitness"] });
    expect(fit[0].content).toContain("fun run");
  });

  it("edits with audit trail, disables/enables, and excludes disabled from retrieval", async () => {
    const edited = await updateMemory(jobId, { content: "User works as a senior primary-school teacher in Leeds." });
    expect(edited.content).toContain("senior");
    expect((await retrieveMemories({ query: "teacher job" }))[0].content).toContain("senior");
    await setMemoryStatus(jobId, "disabled");
    expect((await retrieveMemories({ query: "teacher job" })).some((x) => x.id === jobId)).toBe(false);
    await setMemoryStatus(jobId, "active");
    const events = (await listMemoryEvents(jobId)).map((e) => e.eventType);
    expect(events).toEqual(expect.arrayContaining(["created", "edited", "disabled", "enabled"]));
    const edit = (await listMemoryEvents(jobId)).find((e) => e.eventType === "edited")!;
    expect(JSON.stringify(edit.before)).toContain("User works as a primary-school teacher");
  });

  it("SUPERSEDES an outdated memory instead of adding a contradiction", async () => {
    const { old, new: neu } = await supersedeMemory(jobId, "User left the school and now works full-time in their own bakery.");
    expect(old.status).toBe("superseded");
    expect(old.supersededBy).toBe(neu.id);
    expect(neu.status).toBe("active");
    const active = await listMemories({ q: "school" });
    expect(active.filter((m) => m.status === "active").length).toBe(1);
    const all = await listMemories({ status: "all", q: "school" });
    expect(all.length).toBe(2);
    expect((await retrieveMemories({ query: "where does the user work?" })).some((x) => x.id === jobId)).toBe(false);
    expect((await listMemoryEvents(jobId)).map((e) => e.eventType)).toContain("superseded");
    await expect(supersedeMemory(jobId, "again")).rejects.toThrow(/already been superseded/);
  });

  it("candidate confirm / reject / delete", async () => {
    const c = await createMemory({ content: "User may be avoiding a difficult conversation with their manager.", kind: "HYPOTHESIS", status: "candidate", source: "conversation", confidence: 0.4 });
    expect(c.status).toBe("candidate");
    expect((await retrieveMemories({ query: "difficult conversation with manager" })).some((x) => x.id === c.id)).toBe(false); // candidates are not used
    const confirmed = await confirmMemory(c.id);
    expect(confirmed).toMatchObject({ status: "active", userConfirmed: true });
    const c2 = await createMemory({ content: "User dislikes spicy food and therefore avoids many restaurants.", status: "candidate", source: "conversation" });
    expect((await rejectMemory(c2.id)).status).toBe("rejected");
    await deleteMemory(c2.id);
    await expect(getMemory(c2.id)).rejects.toThrow(/not found/i);
    const emb = await queryRows<{ n: string }>("SELECT count(*) AS n FROM embeddings WHERE owner_id = $1", [c2.id]);
    expect(Number(emb[0].n)).toBe(0);
  });

  it("expired memories are not retrieved and reindexing is idempotent", async () => {
    const t = await createMemory({ content: "User is travelling in Japan until the end of the month.", kind: "TEMPORARY_STATE", permanence: "temporary", expiresAt: new Date(Date.now() - 864e5).toISOString() });
    expect((await retrieveMemories({ query: "Is the user travelling in Japan?" })).some((x) => x.id === t.id)).toBe(false);
    expect(await reindexMemories()).toBe(0); // nothing changed ⇒ nothing re-embedded (cost control)
  });
});
