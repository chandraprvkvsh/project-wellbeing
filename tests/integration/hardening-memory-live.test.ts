/** LIVE (real model + real embeddings): the duplicate-fact scenario the UI exposed. Skipped without OPENAI_API_KEY. */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, queryRows } from "@/server/db";
import { addMessage, createConversation } from "@/server/conversations";
import { extractMemoryCandidates } from "@/server/memory/extract";
import { resetPersonalData } from "../helpers/reset";

const HAS_KEY = !!process.env.OPENAI_API_KEY;
const TRIALS = Number(process.env.HARDENING_LIVE_TRIALS ?? 2);

afterAll(() => closePool());
beforeEach(async () => {
  if (HAS_KEY) await resetPersonalData();
});

interface Row { id: string; content: string; status: string; type: string; superseded_by: string | null }
const rows = () => queryRows<Row>("SELECT id, content, status, type, superseded_by FROM memories ORDER BY created_at");

async function say(conversationId: string, text: string, correctionLikely = false) {
  const m = await addMessage({ conversationId, role: "user", content: text });
  return extractMemoryCandidates({ conversationId, userMessageId: m.id, userMessage: text, correctionLikely });
}

describe.skipIf(!HAS_KEY)("live: say the fact twice, correct it once", () => {
  for (const scenario of [
    { name: "identical wording twice", first: "I live in Lisbon.", second: "I live in Lisbon." },
    { name: "re-worded the second time (adds detail)", first: "I live in Lisbon.", second: "Just so you know, I'm based in Lisbon, Portugal." },
  ]) {
    it.each(Array.from({ length: TRIALS }, (_, i) => i + 1))(`${scenario.name} — trial %i`, async (trial) => {
      const conv = await createConversation();
      await say(conv.id, scenario.first);
      await say(conv.id, scenario.second);
      const afterTwice = await rows();
      const lisbonLive = afterTwice.filter((m) => /lisbon/i.test(m.content) && (m.status === "active" || m.status === "candidate"));
      expect(lisbonLive.length, `[${scenario.name} #${trial}] stating it twice must not leave more than 2 live rows (identical wording: exactly 1): ${JSON.stringify(lisbonLive.map((m) => m.content))}`).toBeLessThanOrEqual(2);
      if (scenario.name.startsWith("identical")) expect(lisbonLive).toHaveLength(1);

      await say(conv.id, "That's no longer true — I moved to Berlin and I live there now.", true);
      const end = await rows();
      const activeOld = end.filter((m) => /lisbon/i.test(m.content) && m.status === "active");
      const activeNew = end.filter((m) => /berlin/i.test(m.content) && m.status === "active" && m.type === "semantic");
      expect(activeOld, `[${scenario.name} #${trial}] zero active copies of the old fact: ${JSON.stringify(activeOld.map((m) => m.content))}`).toHaveLength(0);
      expect(activeNew, `[${scenario.name} #${trial}] exactly one active new fact: ${JSON.stringify(activeNew.map((m) => m.content))}`).toHaveLength(1);
      // the chain is consistent: every retired Lisbon row points at an existing row and none loops
      const byId = new Map(end.map((m) => [m.id, m]));
      for (const m of end.filter((x) => /lisbon/i.test(x.content) && x.status === "superseded")) {
        expect(m.superseded_by, `superseded memory "${m.content}" must point at its replacement`).not.toBeNull();
        expect(byId.has(m.superseded_by!)).toBe(true);
        expect(byId.get(m.superseded_by!)!.id).not.toBe(m.id);
      }
      // nothing stale is retrievable as a live fact
      expect(end.filter((m) => /lisbon/i.test(m.content) && ["active", "candidate"].includes(m.status))).toHaveLength(0);
    }, 240_000);
  }
});
