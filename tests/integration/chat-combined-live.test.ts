/**
 * LIVE combined test (real example-model at the configured effort, real hosted web search through the multi-pass
 * `research_web` tool, real embeddings/retrieval, real Postgres test DB): the advisor must combine personal context,
 * memory, library knowledge AND current web research into one grounded answer. Skipped without OPENAI_API_KEY.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ChatStreamEvent, EvidenceItem } from "@/shared/types";
import { ai } from "@/server/ai";
import { closePool, queryRows } from "@/server/db";
import * as context from "@/server/context";
import { createMemory } from "@/server/memory";
import { deleteKnowledgeSource, ingestSource, ingestUpload, processIngestionQueue } from "@/server/rag";
import { runChat } from "@/server/orchestrator";
import { clearResearchCache } from "@/server/research";
import { updateSettings } from "@/server/settings";
import { resetPersonalData } from "../helpers/reset";

const hasKey = !!process.env.OPENAI_API_KEY;
afterAll(() => closePool());

// ---- the synthetic persona (the ONLY personal facts the answer may rely on) -----------------------------------------
const PERSONA = [
  "The user works as a primary-school teacher.",
  "Goal: open a small neighbourhood bakery in roughly twelve months.",
  "Savings: about six months of expenses saved.",
  "Risk tolerance: moderate-to-low; decision principle: wants a successful trial run (a weekend market stall) before giving up teaching.",
  "Their partner is supportive but wants a clear plan.",
];

// SYNTHETIC library fixture (public visibility → evidence type BOOK). Written for this test, not a real source.
const BOOK = `SYNTHETIC FIXTURE — The Small Business Planning Handbook

CHAPTER I. When to Leave a Job

The decision to leave stable employment for a small business should be staged, not leaped. Owners who first test demand while employed, ideally reaching a first paying customer, face much lower regret and lower failure rates than those who quit on conviction alone. A useful rule of thumb is to hold at least six to twelve months of personal expenses in savings before going full time, because permits and first sales both take longer than owners expect. ${"Test demand before you resign; let sales, not enthusiasm, make the decision. ".repeat(3)}

CHAPTER II. Savings and Risk

Months of cover are personal savings divided by monthly expenses. Cutting monthly expenses by even twenty percent extends that cover considerably, and a small shop with steady early sales can break even without outside borrowing. ${"An owner's risk tolerance should determine how much savings is enough: the lower the tolerance, the longer the buffer and the stronger the evidence required before quitting. ".repeat(3)} Partners and family should be part of the decision, with an explicit trigger point agreed in advance for returning to teaching.`;

let bookSourceId = "";

async function chat(message: string) {
  const events: ChatStreamEvent[] = [];
  const t0 = performance.now();
  let firstDelta = 0;
  await runChat({ message }, (e) => {
    if (e.type === "delta" && !firstDelta) firstDelta = performance.now() - t0;
    events.push(e);
  }, new AbortController().signal, "combined-live");
  const done = events.find((e): e is Extract<ChatStreamEvent, { type: "done" }> => e.type === "done");
  return { events, done, firstDeltaMs: Math.round(firstDelta), totalMs: Math.round(performance.now() - t0) };
}

describe.skipIf(!hasKey)("combined live: personal context + memory + library + web research + tools", () => {
  beforeAll(async () => {
    await resetPersonalData();
    clearResearchCache();
    await updateSettings({ webSearchEnabled: true, ragEnabled: true, personalContextEnabled: true, memoryEnabled: true, researchDepth: "auto", debugMode: false });
    await context.saveContextDoc("career", "# Career\n\n- Primary-school teacher.\n- Goal: open a small neighbourhood bakery in roughly twelve months.\n", { source: "manual", changeSummary: "combined live test" });
    await context.saveContextDoc("finances", "# Finances\n\n- About six months of expenses saved (for the bakery plan).\n", { source: "manual", changeSummary: "combined live test" });
    await context.saveContextDoc("personality", "# Personality\n\n- Risk tolerance: moderate-to-low.\n- Decision principle: wants a successful trial run before giving up teaching.\n", { source: "manual", changeSummary: "combined live test" });
    await createMemory({ content: "The user's partner is supportive of the bakery plan but wants a clear plan.", kind: "FACT", domain: "relationships", importance: 0.8 });
    await createMemory({ content: "The user wants a successful trial run (a weekend market stall) before they quit their job.", kind: "PREFERENCE", domain: "career", importance: 0.9 });
    const up = await ingestUpload({ filename: "small-business-handbook.txt", buffer: Buffer.from(BOOK), title: "The Small Business Planning Handbook", author: "Synthetic Author", category: "small-business", visibility: "PUBLIC" });
    bookSourceId = up.source.id;
    await processIngestionQueue().catch(() => undefined);
    await ingestSource(bookSourceId).catch(() => undefined);
  }, 240_000);

  afterAll(async () => {
    if (bookSourceId) await deleteKnowledgeSource(bookSourceId).catch(() => undefined);
  });

  it("answers a complex, time-sensitive decision question by combining ALL evidence types, with real citations", async () => {
    const { events, done, firstDeltaMs, totalMs } = await chat("Should I leave my job to open my bakery, given the current small-business lending climate? What should I weigh and what should I do next?");
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    expect(done, "done event").toBeDefined();
    const answer = done!.message.content;
    if (process.env.COMBINED_LIVE_DUMP) (await import("node:fs")).writeFileSync(process.env.COMBINED_LIVE_DUMP, answer);
    const evidence: EvidenceItem[] = done!.message.metadata.evidence ?? [];
    const byType = (t: EvidenceItem["type"]) => evidence.filter((e) => e.type === t);

    const meta = events.find((e): e is Extract<ChatStreamEvent, { type: "meta" }> => e.type === "meta")!;
    const [lat] = await queryRows<{ latency_ms: Record<string, number> }>("SELECT latency_ms FROM retrieval_logs WHERE message_id = $1", [meta.assistantMessageId]);
    const [calls] = await queryRows<{ n: string; ms: string }>("SELECT count(*) AS n, coalesce(sum(latency_ms),0) AS ms FROM tool_calls WHERE message_id = $1", [meta.assistantMessageId]);
    const metricsLine = `[combined-live] model=${done!.message.metadata.model} first-token=${firstDeltaMs}ms total=${totalMs}ms evidence={P:${evidence.filter((e) => e.type === "PERSONAL_CONTEXT").length},M:${evidence.filter((e) => e.type === "MEMORY").length},K:${evidence.filter((e) => e.type === "BOOK").length},U:${evidence.filter((e) => e.type === "USER_DOCUMENT").length},W:${evidence.filter((e) => e.type === "WEB").length}} tools=${(done!.message.metadata.toolActivity ?? []).map((t) => t.name).join(",")} usage=${JSON.stringify(done!.message.metadata.usage)} stages=${JSON.stringify(lat?.latency_ms)} toolCalls=${calls.n} toolMs=${calls.ms}`;
    console.log(metricsLine);
    if (process.env.COMBINED_LIVE_METRICS_FILE) (await import("node:fs")).appendFileSync(process.env.COMBINED_LIVE_METRICS_FILE, metricsLine + "\n");
    // --- every evidence family is present
    expect(byType("PERSONAL_CONTEXT").length, "personal context").toBeGreaterThan(0);
    expect(byType("MEMORY").length + byType("CONVERSATION").length, "memory").toBeGreaterThan(0);
    expect(byType("BOOK").length + byType("RESEARCH").length + byType("USER_DOCUMENT").length, "library").toBeGreaterThan(0);
    const web = byType("WEB");
    expect(web.length, "web evidence").toBeGreaterThan(0);

    // --- the research tool really ran: ≥2 distinct domains, progress events, logged
    expect(new Set(web.map((w) => w.source.domain)).size, "distinct web domains").toBeGreaterThanOrEqual(2);
    const rw = events.filter((e): e is Extract<ChatStreamEvent, { type: "tool" }> => e.type === "tool" && e.tool.name === "research_web");
    expect(rw.length, "research_web tool events").toBeGreaterThan(1);
    const summaries = rw.map((e) => e.tool.summary ?? "");
    expect(summaries.some((s) => /Planning/.test(s)), "planning progress").toBe(true);
    expect(summaries.some((s) => /Searching \d+ angle/.test(s)), "search progress").toBe(true);
    expect(summaries.some((s) => /Cross-checking/.test(s)), "cross-check progress").toBe(true);
    expect(rw[rw.length - 1].tool.status).toBe("ok");
    expect(events.filter((e) => e.type === "web_source").length).toBeGreaterThanOrEqual(2);

    // --- citations: P + (K or U) + W present, and EVERY cited label maps to emitted evidence
    const cited = [...new Set([...answer.matchAll(/\[([PMCKUW]\d+)\]/g)].map((m) => m[1]))];
    const labels = new Set(evidence.map((e) => e.label));
    expect(cited.some((c) => c.startsWith("P")), "cites personal context").toBe(true);
    expect(cited.some((c) => c.startsWith("K") || c.startsWith("U")), "cites the library").toBe(true);
    expect(cited.some((c) => c.startsWith("W")), "cites the web").toBe(true);
    for (const c of cited) expect(labels.has(c), `citation [${c}] maps to emitted evidence`).toBe(true);

    // --- states when the live facts were true
    expect(answer, "as-of date").toMatch(/as of\b|\b2026\b|\bOctober\b|\bthis year\b/i);
    // --- concrete next steps
    expect(answer, "concrete, dated next steps").toMatch(/next steps?|what to do|action plan|do next|this week|by \d{1,2} \w+|by (the )?end of|\bthrough \d{1,2} \w+/i);

    // --- no invented personal facts: judged against the persona
    const verdict = await ai().generateJSON({
      reasoningEffort: "medium",
      schemaName: "grounding_check",
      schema: z.object({ unsupported_personal_claims: z.array(z.string()), invented_numbers_about_user: z.array(z.string()) }),
      instructions: "You audit an AI advisor's answer for fabricated PERSONAL facts. List statements about the USER'S OWN life (job, money, family, plans, feelings, history) that are NOT supported by the persona below. General-world facts, web findings, hypotheticals ('if you…') and advice are NOT personal claims. Numbers about the user (savings, income, months) must match the persona exactly or be absent.",
      input: `PERSONA (the only known facts about the user):\n${PERSONA.map((p) => `- ${p}`).join("\n")}\n\nANSWER TO AUDIT:\n${answer}`,
      purpose: "grounding_check",
    });
    expect(verdict.data.unsupported_personal_claims, JSON.stringify(verdict.data)).toEqual([]);
    expect(verdict.data.invented_numbers_about_user, JSON.stringify(verdict.data)).toEqual([]);

  }, 360_000);

  it("does not call web research for a personal/timeless question (cost + privacy control)", async () => {
    const { events, done } = await chat("What are my current goals, and what does my risk tolerance imply for them?");
    expect(done).toBeDefined();
    expect(events.some((e) => e.type === "tool" && e.tool.name === "research_web")).toBe(false);
    expect(done!.message.metadata.evidence?.some((e) => e.type === "WEB") ?? false).toBe(false);
    expect(done!.message.content).toMatch(/bakery|twelve months|12 months/i);
  }, 240_000);
});
