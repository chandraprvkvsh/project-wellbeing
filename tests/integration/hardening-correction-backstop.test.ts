/** Offline (fake model): even when the reconcile step wrongly says "unrelated"/"refines", a plain correction supersedes the old fact. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setAIProvider, type AIProvider } from "@/server/ai";
import { resetEnvCache } from "@/server/config";
import { closePool, queryRows } from "@/server/db";
import { addMessage, createConversation } from "@/server/conversations";
import { extractMemoryCandidates } from "@/server/memory/extract";
import { createMemory } from "@/server/memory/store";
import { resetPersonalData } from "../helpers/reset";

beforeAll(() => {
  process.env.OPENAI_API_KEY = ""; // no embeddings ⇒ lexical retrieval; the provider below is injected, so no real calls
  resetEnvCache();
});
beforeEach(() => resetPersonalData());
afterAll(async () => {
  setAIProvider(undefined);
  await closePool();
});

function fakeModel(extracted: { content: string; replaces_hint?: string | null; domain?: string | null }, reconcile: "unrelated" | "refines" | "contradicts" | "boom"): AIProvider {
  return {
    name: "fake",
    async generateText() { return { text: "", usage: {}, model: "fake" }; },
    async searchWeb() { throw new Error("no web"); },
    // eslint-disable-next-line require-yield
    async *stream() { throw new Error("no stream"); },
    async generateJSON(req) {
      if (req.schemaName === "memory_extraction") {
        return { data: req.schema.parse({ is_correction: true, memories: [{ type: "semantic", kind: "FACT", domain: extracted.domain ?? null, content: extracted.content, confidence: 0.95, importance: 0.6, permanence: "long_term", expires_in_days: null, occurred_at: null, sensitivity: "none", replaces_hint: extracted.replaces_hint ?? null }] }), usage: {}, model: "fake" };
      }
      if (reconcile === "boom") throw new Error("reconcile unavailable");
      // for "contradicts" the fake model points at the stored pottery memory (parsed from the prompt), like a correct model would
      const text = typeof req.input === "string" ? req.input : "";
      const id = reconcile === "contradicts" ? /id=([0-9a-f-]{36}): [^\n]*pottery/i.exec(text)?.[1] ?? null : null;
      return { data: req.schema.parse({ results: [{ index: 0, relation: reconcile, memory_id: id }] }), usage: {}, model: "fake" };
    },
  };
}

const say = async (text: string, flagged = true) => {
  const conv = await createConversation();
  const m = await addMessage({ conversationId: conv.id, role: "user", content: text });
  return extractMemoryCandidates({ conversationId: conv.id, userMessageId: m.id, userMessage: text, correctionLikely: flagged });
};
const rows = () => queryRows<{ content: string; status: string; superseded_by: string | null }>("SELECT content, status, superseded_by FROM memories ORDER BY created_at");

describe("deterministic correction backstop", () => {
  for (const verdict of ["unrelated", "refines", "boom"] as const) {
    it(`reconcile says "${verdict}" but the user names the old value ⇒ the old memory is still superseded`, async () => {
      await createMemory({ content: "User's favourite hobby is pottery.", domain: "identity", source: "conversation" });
      await createMemory({ content: "User prefers deep work in the morning.", domain: "productivity", source: "conversation" }); // bystander
      setAIProvider(fakeModel({ content: "User's favourite hobby is rock climbing.", domain: "identity" }, verdict));
      const r = await say("That's no longer true — my favourite hobby is now rock climbing, not pottery. (e2e abc123)");
      expect(r.superseded).toHaveLength(1);
      const end = await rows();
      expect(end.filter((m) => /pottery/i.test(m.content) && m.status === "active")).toHaveLength(0);
      expect(end.filter((m) => /climbing/i.test(m.content) && m.status === "active")).toHaveLength(1);
      expect(end.find((m) => /deep work/.test(m.content))!.status).toBe("active"); // bystander untouched
    });
  }

  it("an explicit 'Correction: Y' (old value not named) supersedes the closest same-slot memory", async () => {
    await createMemory({ content: "User's favourite hobby is pottery.", domain: "identity", source: "conversation" });
    setAIProvider(fakeModel({ content: "User's favourite hobby is rock climbing.", domain: "identity" }, "unrelated"));
    await say("Correction: my favourite hobby is rock climbing.");
    const end = await rows();
    expect(end.filter((m) => /pottery/i.test(m.content) && m.status === "active")).toHaveLength(0);
    expect(end.filter((m) => /climbing/i.test(m.content) && m.status === "active")).toHaveLength(1);
  });

  it("does NOT fire for a plain new fact with no correction signal, nor for an unrelated topic", async () => {
    await createMemory({ content: "User's favourite hobby is pottery.", domain: "identity", source: "conversation" });
    setAIProvider(fakeModel({ content: "User's favourite hobby is rock climbing.", domain: "identity" }, "unrelated"));
    // no flag, no cue: the model said "unrelated" and nothing forces a supersession
    await say("I also enjoy rock climbing a lot these days, my favourite hobby is climbing.", false);
    expect((await rows()).filter((m) => /pottery/i.test(m.content) && m.status === "active")).toHaveLength(1);

    await resetPersonalData();
    await createMemory({ content: "User's favourite hobby is pottery.", domain: "identity", source: "conversation" });
    setAIProvider(fakeModel({ content: "User works as a nurse at the city hospital.", domain: "career" }, "unrelated"));
    await say("Actually, I work as a nurse at the city hospital.");
    expect((await rows()).filter((m) => /pottery/i.test(m.content) && m.status === "active")).toHaveLength(1); // different slot ⇒ untouched
  });

  it("the tool-proposed candidate with the identical text no longer blocks the supersession (E2E root cause)", async () => {
    await createMemory({ content: "User's favourite hobby is pottery.", domain: "identity", source: "tool" });
    await createMemory({ content: "User's favourite hobby is rock climbing.", domain: "identity", source: "tool", status: "candidate", userConfirmed: false });
    setAIProvider(fakeModel({ content: "User's favourite hobby is rock climbing.", domain: "identity" }, "contradicts"));
    await say("That's no longer true — my favourite hobby is now rock climbing, not pottery.");
    const end = await rows();
    expect(end.filter((m) => /pottery/i.test(m.content) && m.status === "active")).toHaveLength(0);
    expect(end.filter((m) => /climbing/i.test(m.content) && ["active", "candidate"].includes(m.status))).toHaveLength(1);
    expect(end.filter((m) => /climbing/i.test(m.content) && m.status === "active")).toHaveLength(1);
  });
});
