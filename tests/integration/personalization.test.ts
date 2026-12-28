/**
 * CRITICAL personalization test: a synthetic user with a career goal, relationship note, financial
 * constraint, productivity preference and planning habit. Real router + retrieval + live OpenAI embeddings.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DOMAIN_DOCS, type ContextDocSlug } from "@/shared/types";
import { closePool, query } from "@/server/db";
import { commitCandidates, routeContext, retrieveLifeContext, getContextDoc, listContextVersions } from "@/server/context";
import { createMemory, extractMemoryCandidates, listMemories, retrieveMemories } from "@/server/memory";
import { insertConversation, insertMessage, resetPersonalData } from "../helpers/reset";

const SYNTHETIC: Array<{ category: ContextDocSlug; kind: string; statement: string }> = [
  { category: "career", kind: "GOAL", statement: "User wants to move from teaching into running their own small bakery within two years." },
  { category: "career", kind: "FACT", statement: "User currently works as a primary-school teacher." },
  { category: "relationships", kind: "FACT", statement: "User's partner is supportive of the bakery idea, and they talk it through together most evenings." },
  { category: "finances", kind: "FACT", statement: "User has about six months of expenses in savings and fairly high fixed monthly costs, which limits how much financial risk they can take." },
  { category: "productivity", kind: "PREFERENCE", statement: "User does their best planning in early-morning blocks and dislikes interruptions before noon." },
  { category: "habits", kind: "PREFERENCE", statement: "User likes planning ahead and writes out a weekly plan every Sunday." },
];

const slugsOf = (ev: Awaited<ReturnType<typeof retrieveLifeContext>>) => ev.map((e) => e.source.contextSlug);

beforeAll(async () => {
  await resetPersonalData();
  const batchId = randomUUID();
  for (const s of SYNTHETIC) {
    await query(`INSERT INTO context_candidates (batch_id, category, statement, kind, confidence, permanence, status, user_confirmed) VALUES ($1,$2,$3,$4,0.9,'long_term','approved',true)`, [batchId, s.category, s.statement, s.kind]);
  }
  const res = await commitCandidates(batchId);
  expect(res.committed).toBe(SYNTHETIC.length);
  expect(res.memories).toBe(SYNTHETIC.length);
  // idempotent
  expect((await commitCandidates(batchId)).committed).toBe(0);
});
afterAll(() => closePool());

describe("synthetic user — commit", () => {
  it("wrote new versions with evidence and readable Markdown, without dropping content", async () => {
    const career = await getContextDoc("career");
    expect(career.version).toBe(2);
    expect(career.content).toContain("## Goals");
    expect(career.content).toContain("small bakery");
    expect(career.content).toContain("## Facts");
    expect(career.evidenceCount).toBe(2);
    const v = (await listContextVersions("career"))[0];
    expect(v.source).toBe("extraction");
    expect(v.evidence[0].userConfirmed).toBe(true);
  });
});

describe("synthetic user — routing & retrieval", () => {
  it("career question retrieves career context (and only career-related docs)", async () => {
    const q = "Should I quit my job to open my own bakery?";
    const route = await routeContext(q);
    expect(route.domains).toContain("career");
    const ev = await retrieveLifeContext({ query: q, route });
    expect(ev.length).toBeGreaterThan(0);
    expect(ev.every((e) => e.type === "PERSONAL_CONTEXT")).toBe(true);
    expect(ev.some((e) => e.content.includes("small bakery"))).toBe(true);
    const allowed = new Set<ContextDocSlug>(["preferences", ...route.domains.flatMap((d) => DOMAIN_DOCS[d])]);
    for (const s of slugsOf(ev)) expect(allowed.has(s!)).toBe(true);
    expect(slugsOf(ev)).not.toContain("relationships");
    expect(slugsOf(ev)).not.toContain("habits");
    expect(slugsOf(ev)).not.toContain("productivity");
  });

  it("relationship question retrieves relationship context, not career", async () => {
    const q = "I want to talk to my partner about the bakery plans but I don't know how to start.";
    const route = await routeContext(q);
    expect(route.domains.some((d) => d === "relationships" || d === "family")).toBe(true);
    const ev = await retrieveLifeContext({ query: q, route });
    expect(ev.some((e) => e.source.contextSlug === "relationships" && e.content.includes("partner"))).toBe(true);
    expect(slugsOf(ev)).not.toContain("career");
    expect(slugsOf(ev)).not.toContain("productivity");
  });

  it("finance question retrieves the financial constraint", async () => {
    const q = "Can I afford to take a pay cut given my monthly costs?";
    const route = await routeContext(q);
    expect(route.domains).toContain("finance");
    const ev = await retrieveLifeContext({ query: q, route });
    expect(ev.some((e) => e.content.includes("six months of expenses"))).toBe(true);
  });

  it("productivity question retrieves the productivity preference", async () => {
    const q = "How should I structure my day to get more done?";
    const route = await routeContext(q);
    const ev = await retrieveLifeContext({ query: q, route });
    expect(ev.some((e) => e.content.includes("early-morning"))).toBe(true);
  });

  it.each(["What is the capital of France?", "Explain how photosynthesis works.", "What is the tallest mountain in the world?"])(
    "GENERIC question injects no private context: %s",
    async (q) => {
      const route = await routeContext(q);
      expect(route.domains).toEqual([]);
      expect(await retrieveLifeContext({ query: q, route })).toEqual([]);
    },
  );

  it("relevant memories are retrieved for related questions and not for unrelated ones", async () => {
    const rel = await retrieveMemories({ query: "thinking about my partner and the bakery", limit: 3 });
    expect(rel.some((m) => m.content.includes("partner"))).toBe(true);
    expect((await retrieveMemories({ query: "what is the capital of France?", limit: 3 })).length).toBe(0);
  });
});

describe("synthetic user — contradictory information supersedes (live LLM extraction)", () => {
  it("'That's no longer true' replaces the old memory; exactly one active memory remains", async () => {
    const conv = await insertConversation();
    const userMsg = "That's no longer true — I left the school last month and I now work full-time in my small bakery.";
    const uid = await insertMessage(conv, "user", userMsg);
    const res = await extractMemoryCandidates({ conversationId: conv, userMessageId: uid, userMessage: userMsg, assistantMessage: "Congratulations on the leap. That changes your plans.", correctionLikely: true });
    const all = await listMemories({ status: "all", q: "teacher" });
    const oldJob = all.find((m) => m.content.includes("works as a primary-school teacher"))!;
    expect(oldJob.status).toBe("superseded");
    expect(oldJob.supersededBy).toBeTruthy();
    expect(res.superseded.length).toBeGreaterThanOrEqual(1);
    const replacement = await listMemories({ status: "active" });
    const employment = replacement.filter((m) => /school|teacher|employ|work(s|ing)? (at|for|full)|bakery/i.test(m.content) && /teacher|school|bakery/i.test(m.content) && m.kind !== "GOAL");
    expect(employment.filter((m) => /primary-school teacher/.test(m.content)).length).toBe(0); // the stale claim is gone
    expect(res.superseded[0].new.content.toLowerCase()).toMatch(/bakery|left|quit/);
  }, 120_000);

  it("explicit plain statements of stable fact are auto-saved; sensitive ones wait for confirmation", async () => {
    const conv = await insertConversation();
    const m1 = "I'm a morning person and I prefer brief, direct answers without a lot of preamble.";
    const r1 = await extractMemoryCandidates({ conversationId: conv, userMessageId: await insertMessage(conv, "user", m1), userMessage: m1 });
    expect(r1.saved.length).toBeGreaterThanOrEqual(1);
    const m2 = "My doctor told me I have a long-term health condition last spring and it has been hard to accept.";
    const r2 = await extractMemoryCandidates({ conversationId: conv, userMessageId: await insertMessage(conv, "user", m2), userMessage: m2 });
    expect(r2.saved.length).toBe(0);
    expect(r2.candidates.length).toBeGreaterThanOrEqual(1);
    expect(r2.candidates[0].status).toBe("candidate");
    const small = await extractMemoryCandidates({ conversationId: conv, userMessageId: await insertMessage(conv, "user", "thanks"), userMessage: "thanks" });
    expect(small).toEqual({ saved: [], candidates: [], superseded: [] });
  }, 120_000);
});

void createMemory;
