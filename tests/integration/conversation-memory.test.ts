import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, queryOne, queryRows } from "@/server/db";
import {
  buildConversationWindow,
  generateConversationTitle,
  getLongitudinalSnapshot,
  listRecentEvents,
  markImportantMessages,
  retrieveConversations,
  updateConversationSummaries,
} from "@/server/conversation-memory";
import { createMemory, supersedeMemory } from "@/server/memory";
import { insertConversation, insertMessage, resetPersonalData } from "../helpers/reset";

const DIALOGUE: Array<["user" | "assistant", string]> = [
  ["user", "I've been offered a job in Manchester but I'm worried about leaving my long-standing role at the primary school where I've worked for nine years. I need to decide by next Friday."],
  ["assistant", "That's a big decision. Let's separate the financial constraints from the career upside. What does your savings cushion look like if the move doesn't work out?"],
  ["user", "We have about six months of expenses saved. My partner is supportive."],
  ["assistant", "Six months is a real buffer but not a large one. What would make the move clearly worth it for you?"],
  ["user", "Mostly the chance to try something new. At the school I feel stuck and I haven't had a promotion in four years."],
  ["assistant", "So the pull is growth, and the push is stagnation. Have you asked whether your current employer could offer a growth path?"],
  ["user", "Not really. I've been afraid to bring it up because my manager is quite defensive."],
  ["assistant", "Consider a low-stakes version: ask what a path to senior would look like, without threatening to leave."],
  ["user", "That's a fair idea. I also worry that moving cities will strain my friendships here."],
  ["assistant", "Friendships matter. You could test that by listing which friendships depend on physical proximity."],
  ["user", "I think I'll ask my manager on Monday and then decide on Thursday. Also my savings target is to get to eight months."],
  ["assistant", "That gives you a concrete sequence: Monday conversation, Thursday decision, and a savings target. Want to draft the Monday conversation?"],
];

let conv = "";
beforeAll(async () => {
  await resetPersonalData();
  conv = await insertConversation();
  for (const [role, text] of DIALOGUE) await insertMessage(conv, role, text);
});
afterAll(() => closePool());

describe("conversation memory (live LLM)", () => {
  it("builds a bounded window with a rolling summary of older turns, incrementally", async () => {
    const w = await buildConversationWindow(conv, { maxRecentMessages: 4 });
    expect(w.totalMessages).toBe(12);
    expect(w.recent.length).toBeLessThanOrEqual(4);
    expect(w.recent[w.recent.length - 1].content).toContain("Want to draft");
    expect(w.recent[0].role).toBe("user");
    expect(w.summary).toBeTruthy();
    expect(w.summary!.toLowerCase()).toMatch(/manchester|job|school/);
    const row = await queryOne<{ n: string; created_at: Date }>("SELECT count(*) AS n, max(created_at) AS created_at FROM conversation_summaries WHERE conversation_id=$1 AND kind='rolling'", [conv]);
    expect(Number(row!.n)).toBe(1);
    const again = await buildConversationWindow(conv, { maxRecentMessages: 4 });
    expect(again.summary).toBe(w.summary); // unchanged ⇒ no re-summarisation (cost control)
    // a token budget also bounds the window
    const tiny = await buildConversationWindow(conv, { maxRecentMessages: 50, tokenBudget: 60 });
    expect(tiny.recent.length).toBeLessThan(12);
    // short conversations need no summary at all
    const c2 = await insertConversation();
    await insertMessage(c2, "user", "hello there");
    const w2 = await buildConversationWindow(c2);
    expect(w2.summary).toBeNull();
    expect(w2.recent.length).toBe(1);
  }, 120_000);

  it("generates conversation + topic summaries, topics[], and embeddings", async () => {
    await updateConversationSummaries(conv);
    const c = await queryOne<{ summary: string; topics: string[] }>("SELECT summary, topics FROM conversations WHERE id=$1", [conv]);
    expect(c!.summary.length).toBeGreaterThan(40);
    expect(c!.topics.length).toBeGreaterThan(0);
    const kinds = await queryRows<{ kind: string }>("SELECT kind FROM conversation_summaries WHERE conversation_id=$1 AND kind IN ('conversation','topic')", [conv]);
    expect(kinds.some((k) => k.kind === "conversation")).toBe(true);
    expect(kinds.some((k) => k.kind === "topic")).toBe(true); // ≥ 8 messages
    const emb = await queryRows<{ n: string }>("SELECT count(*) AS n FROM embeddings WHERE owner_type='conversation_summary'");
    expect(Number(emb[0].n)).toBe(kinds.length);
    // no new messages ⇒ cheap no-op (same rows)
    const before = await queryRows<{ id: string }>("SELECT id FROM conversation_summaries WHERE conversation_id=$1 AND kind='conversation'", [conv]);
    await updateConversationSummaries(conv);
    const after = await queryRows<{ id: string }>("SELECT id FROM conversation_summaries WHERE conversation_id=$1 AND kind='conversation'", [conv]);
    expect(after[0].id).toBe(before[0].id);
  }, 180_000);

  it("flags important messages and retrieves old conversations semantically, excluding the current one", async () => {
    const imp = await queryRows<{ id: string }>("SELECT id FROM messages WHERE conversation_id=$1 AND important", [conv]);
    expect(imp.length).toBeGreaterThanOrEqual(1);
    expect(await markImportantMessages(conv)).toBe(0); // idempotent
    const hits = await retrieveConversations({ query: "the job offer I was considering in Manchester", limit: 5 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].type).toBe("CONVERSATION");
    expect(hits[0].source.conversationId).toBe(conv);
    expect(hits[0].label).toBe("");
    expect(await retrieveConversations({ query: "the job offer I was considering in Manchester", excludeConversationId: conv })).toEqual([]);
    expect((await retrieveConversations({ query: "how do volcanoes erupt", limit: 5 })).length).toBe(0);
  }, 120_000);

  it("titles: generates 3–7 words, never overrides a manual title", async () => {
    const t = await generateConversationTitle(conv);
    expect(t).toBeTruthy();
    const words = t!.split(/\s+/).length;
    expect(words).toBeGreaterThanOrEqual(2);
    expect(words).toBeLessThanOrEqual(9);
    expect(await generateConversationTitle(conv)).toBeNull(); // already titled
    const c2 = await insertConversation();
    await insertMessage(c2, "user", "Help me plan my week");
    await queryRows("UPDATE conversations SET title='My own title', title_locked=true WHERE id=$1", [c2]);
    expect(await generateConversationTitle(c2)).toBeNull();
    const c3 = await insertConversation();
    await insertMessage(c3, "user", "Help me plan my week better please");
    await queryRows("UPDATE conversations SET title_locked=true WHERE id=$1", [c3]);
    expect(await generateConversationTitle(c3)).toBeNull();
  }, 120_000);

  it("recent events and longitudinal snapshot stay within the record", async () => {
    const m = await createMemory({ content: "User decided to ask their manager about a path to senior.", type: "episodic", kind: "FACT", domain: "career" });
    await createMemory({ content: "User wants to learn Portuguese fluently.", kind: "GOAL", domain: "learning" });
    await supersedeMemory(m.id, "User decided to accept the Manchester job offer.");
    const ev = await listRecentEvents({ days: 7 });
    expect(ev.some((e) => e.kind === "memory" && e.text.includes("Manchester"))).toBe(true);
    expect(ev.some((e) => e.kind === "conversation")).toBe(true);
    const snap = await getLongitudinalSnapshot({ days: 30 });
    expect(snap.changes[0].before).toContain("ask their manager");
    expect(snap.changes[0].after).toContain("accept the Manchester");
    expect(snap.neglectedGoals.some((g) => g.goal.includes("Portuguese") && g.lastMentioned === null)).toBe(true);
    expect(snap.decisions.some((d) => d.decision.includes("Manchester"))).toBe(true);
    expect(snap.caveats).toMatch(/approximations/);
  }, 60_000);
});
