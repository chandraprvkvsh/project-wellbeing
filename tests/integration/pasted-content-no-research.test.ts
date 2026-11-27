import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetEnvCache } from "@/server/config";
import { closePool } from "@/server/db";
import { runChat } from "@/server/orchestrator";
import { updateSettings } from "@/server/settings";
import { collect, makeDeps } from "../helpers/chat-fakes";
import { resetPersonalData } from "../helpers/reset";

/** A request to work on text the user pasted (summarise, translate, rewrite) has everything it needs: no web research. */
const fixture = vi.hoisted(() => ({ researchCalls: 0 }));
vi.mock("@/server/tools", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/tools")>();
  return { ...original, executeTool: vi.fn(async (ctx, call) => {
    if (call.name !== "research_web") return original.executeTool(ctx, call);
    fixture.researchCalls++;
    return { ok: false, output: '{"error":"search unavailable"}', summary: "unavailable" };
  }) };
});
beforeEach(async () => { fixture.researchCalls = 0; vi.stubEnv("AI_PROVIDER", "ollama"); vi.stubEnv("RESEARCH_MODE", "tool"); resetEnvCache(); await resetPersonalData(); });
afterEach(async () => { await resetPersonalData(); vi.unstubAllEnvs(); resetEnvCache(); });
afterAll(() => closePool());

async function ask(message: string, intent: "factual" | "learning" = "factual") {
  await updateSettings({ webSearchEnabled: true, personalContextEnabled: false, researchDepth: "quick" });
  const answer = "Here is a short summary of the text you pasted.";
  const { deps } = makeDeps({ analysis: { intent, usePersonalContext: false, useKnowledge: false, useWeb: false, sensitivities: [] }, streamEvents: async function* () {
    yield { type: "text_delta", text: answer }; yield { type: "completed", text: answer, usage: {}, model: "fixture" };
  } });
  const ai = deps.ai(); const generate = ai.generateJSON.bind(ai);
  ai.generateJSON = async (req) => req.schemaName === "public_research_question"
    ? { data: req.schema.parse({ question: "What is the capital city of Australia?" }), usage: {}, model: "fixture" }
    : generate(req);
  const events = await collect((emit) => runChat({ message, overrides: { webSearch: true, personalContext: false } }, emit, new AbortController().signal, "pasted-test", deps));
  const done = events.find((e) => e.type === "done");
  if (!done || done.type !== "done") throw new Error("chat did not complete");
  return done.message.content;
}
const page = "The committee met on Tuesday and agreed to move the launch to the second quarter. ".repeat(12);

it.each(["Summarize this page for me:", "Please translate this text into plain English:", "Rewrite the following to be shorter:"])("%s does not require web research", async (lead) => {
  const text = await ask(`${lead}\n\n${page}`);
  expect(fixture.researchCalls).toBe(0);
  expect(text).toContain("short summary");
  expect(text).not.toMatch(/research was unavailable|could not verify/i);
});
it("a short factual question still goes through research", async () => {
  await ask("What is the capital of Australia?");
  expect(fixture.researchCalls).toBeGreaterThan(0);
});
it("an explicit request to search the web is still honoured even with pasted text", async () => {
  await ask(`Search the web and check this claim:\n\n${page}`);
  expect(fixture.researchCalls).toBeGreaterThan(0);
});
