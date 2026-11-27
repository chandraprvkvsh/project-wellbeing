/**
 * LIVE regression (real model + embeddings + the REAL chat pipeline): the E2E "correction in chat supersedes the old
 * memory" scenario — two separate POST /api/chat-equivalent runs, each in a NEW conversation. Skipped without a key.
 * HARDENING_LIVE_TRIALS sets the repetitions (default 3).
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { ChatStreamEvent } from "@/shared/types";
import { closePool, queryRows } from "@/server/db";
import { addMessage, createConversation } from "@/server/conversations";
import { extractMemoryCandidates } from "@/server/memory/extract";
import { createMemory } from "@/server/memory/store";
import { runChat } from "@/server/orchestrator";
import { defaultDeps } from "@/server/orchestrator/default-deps";
import { defaultSettings, updateSettings } from "@/server/settings";
import { collect } from "../helpers/chat-fakes";
import { resetPersonalData } from "../helpers/reset";

const HAS_KEY = !!process.env.OPENAI_API_KEY;
const TRIALS = Number(process.env.HARDENING_LIVE_TRIALS ?? 3);
afterAll(() => closePool());
beforeEach(async () => {
  if (!HAS_KEY) return;
  await resetPersonalData();
  await updateSettings({ ...defaultSettings() }); // Explicit default-settings fixture; provider/model configuration comes from the test environment.
});

interface Row { id: string; content: string; status: string; type: string; source: string; superseded_by: string | null }
const memories = () => queryRows<Row>("SELECT id, content, status, type, source, superseded_by FROM memories ORDER BY created_at");

async function chat(message: string): Promise<ChatStreamEvent[]> {
  const deps = await defaultDeps();
  return collect((emit) => runChat({ message }, emit, new AbortController().signal, "live-correction", deps)); // NO conversationId ⇒ a new conversation
}
const hobbies = (rows: Row[], word: RegExp, statuses = ["active", "candidate"]) => rows.filter((m) => word.test(m.content) && statuses.includes(m.status));

interface Variant { name: string; background?: boolean; first: (run: string) => string; second: (run: string) => string; oldFact: RegExp; newFact: RegExp }
const VARIANTS: Variant[] = [
  { name: "E2E: no longer true — X is now Y", first: (r) => `Remember that my favourite hobby is pottery. (e2e ${r})`, second: (r) => `That's no longer true — my favourite hobby is now rock climbing, not pottery. (e2e ${r})`, oldFact: /pottery/i, newFact: /climbing/i },
  { name: "E2E with the live stack's other memories present", background: true, first: (r) => `Remember that my favourite hobby is pottery. (e2e ${r})`, second: (r) => `That's no longer true — my favourite hobby is now rock climbing, not pottery. (e2e ${r})`, oldFact: /pottery/i, newFact: /climbing/i },
  { name: "Actually it's Y, not X", first: () => "Remember that my favourite hobby is pottery.", second: () => "Actually it's rock climbing, not pottery.", oldFact: /pottery/i, newFact: /climbing/i },
  { name: "I changed my mind: Y instead of X", first: () => "Remember that my favourite hobby is pottery.", second: () => "I changed my mind: rock climbing instead of pottery.", oldFact: /pottery/i, newFact: /climbing/i },
  { name: "Correction: Y", first: () => "Remember that my favourite hobby is pottery.", second: () => "Correction: my favourite hobby is rock climbing.", oldFact: /pottery/i, newFact: /climbing/i },
];

describe.skipIf(!HAS_KEY)("live regression: a correction in a NEW conversation supersedes the old memory (real chat pipeline)", () => {
  for (const v of VARIANTS) {
    it.each(Array.from({ length: TRIALS }, (_, i) => i + 1))(`${v.name} — trial %i`, async (trial) => {
      const run = Math.random().toString(36).slice(2, 8);
      if (v.background) {
        // what the long-lived live stack already holds when the E2E runs (other tests' memories + a context doc)
        for (const [c, d] of [["User is considering leaving their current job to open a bakery.", "career"], [`User now lives in Berlin (e2e ${run}).`, "identity"], ["User prefers deep work in the morning.", "productivity"], ["User wants to open a small bakery within three years.", "career"]] as const) {
          await queryRows("INSERT INTO memories (type, kind, domain, content, status, user_confirmed, confidence, importance, source) VALUES ('semantic','FACT',$2,$1,'active',true,0.9,0.6,'conversation') RETURNING id", [c, d]);
        }
      }
      const a = await chat(v.first(run));
      expect(a.some((e) => e.type === "done")).toBe(true);
      const afterFirst = await memories();
      const idsAfterFirst = new Set(afterFirst.map((m) => m.id));
      const oldFact = afterFirst.filter((m) => v.oldFact.test(m.content) && ["active", "candidate"].includes(m.status));
      expect(oldFact.length, `[${v.name} #${trial}] the first statement should be remembered exactly once: ${JSON.stringify(afterFirst.map((m) => [m.content, m.status, m.source]))}`).toBe(1);

      const b = await chat(v.second(run));
      expect(b.some((e) => e.type === "done")).toBe(true);
      const end = await memories();
      const dump = JSON.stringify(end.filter((m) => !/Berlin|bakery|deep work/i.test(m.content) || /pottery|climbing/i.test(m.content)).map((m) => [m.content, m.status, m.type, m.source]));
      // THE assertion: the rows that stated the old fact before the correction must no longer be active/candidate
      for (const o of oldFact) {
        const now = end.find((m) => m.id === o.id)!;
        expect(now.status, `[${v.name} #${trial}] the OLD fact "${o.content}" must be superseded: ${dump}`).toBe("superseded");
        expect(now.superseded_by).not.toBeNull();
      }
      // …and exactly one active semantic statement of the new fact among the rows created by the correction
      const created = end.filter((m) => !idsAfterFirst.has(m.id));
      const fresh = created.filter((m) => v.newFact.test(m.content) && m.status === "active" && m.type === "semantic");
      expect(fresh, `[${v.name} #${trial}] exactly one active new fact: ${dump}`).toHaveLength(1);
      // no active memory still asserts pottery as the hobby: any active mention of pottery must be part of the NEW fact
      // (it mentions the new hobby too, e.g. "rock climbing, not pottery" / "changed from pottery to rock climbing")
      const stale = end.filter((m) => m.status === "active" && /pottery/i.test(m.content) && !v.newFact.test(m.content));
      expect(stale, `[${v.name} #${trial}] nothing may still claim pottery: ${dump}`).toHaveLength(0);
      const byId = new Map(end.map((m) => [m.id, m]));
      for (const m of end.filter((x) => x.status === "superseded")) {
        expect(m.superseded_by, `"${m.content}" superseded without a replacement: ${dump}`).not.toBeNull();
        expect(byId.has(m.superseded_by!)).toBe(true);
      }
    }, 480_000);
  }
});

describe.skipIf(!HAS_KEY)("live regression: the chat model's save_memory had ALREADY proposed the corrected fact (the E2E root cause)", () => {
  it.each(Array.from({ length: TRIALS }, (_, i) => i + 1))("old tool-saved fact + identical tool-proposed candidate, then the real extraction — trial %i", async (trial) => {
    const pottery = await createMemory({ content: "User's favourite hobby is pottery.", domain: "identity", source: "tool", status: "active" });
    await createMemory({ content: "User's favourite hobby is rock climbing.", domain: "identity", source: "tool", status: "candidate", userConfirmed: false });
    const conv = await createConversation();
    const text = "That's no longer true — my favourite hobby is now rock climbing, not pottery. (e2e live)";
    const m = await addMessage({ conversationId: conv.id, role: "user", content: text });
    await extractMemoryCandidates({ conversationId: conv.id, userMessageId: m.id, userMessage: text, correctionLikely: true });
    const end = await memories();
    const dump = JSON.stringify(end.map((x) => [x.content, x.status, x.source]));
    expect(end.find((x) => x.id === pottery.id)!.status, `[#${trial}] pottery must be superseded: ${dump}`).toBe("superseded");
    expect(end.filter((x) => /climbing/i.test(x.content) && x.status === "active"), `[#${trial}] exactly one active climbing: ${dump}`).toHaveLength(1);
    expect(end.filter((x) => /climbing/i.test(x.content) && ["active", "candidate"].includes(x.status)), `[#${trial}] no leftover climbing candidate: ${dump}`).toHaveLength(1);
  }, 240_000);
});
