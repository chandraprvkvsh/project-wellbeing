import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvCache } from "@/server/config";
import { closePool } from "@/server/db";
import { runChat } from "@/server/orchestrator";
import { updateSettings } from "@/server/settings";
import { collect, makeDeps } from "../helpers/chat-fakes";
import { resetPersonalData } from "../helpers/reset";

/** Crisis and emergency pointers must reach the saved answer for urgent messages whatever happened to research. */
const fixture = vi.hoisted(() => ({ mode: "ok" as "ok" | "error", researchCalls: 0 }));
const url = "https://example.org/Study?year=2026";
vi.mock("@/server/tools", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/tools")>();
  return { ...original, executeTool: vi.fn(async (ctx, call) => {
    if (call.name !== "research_web") return original.executeTool(ctx, call);
    fixture.researchCalls++;
    if (fixture.mode === "error") return { ok: false, output: '{"error":"search unavailable"}', summary: "unavailable" };
    const e = ctx.ledger.add({ id: url, label: "", type: "WEB", source: { title: "Retrieved study", url }, content: "Retrieved finding about support.", relevance: 0.9, authority: 0.9, recency: 1, personalRelevance: 0, confidence: 0.8 });
    ctx.surfaced.push(e); ctx.hooks.onWebSources([{ url, title: "Retrieved study", cited: true }]);
    return { ok: true, output: '{"as_of":"2026-10-19","partial":false}', summary: "retrieved" };
  }) };
});

beforeEach(async () => { fixture.mode = "ok"; fixture.researchCalls = 0; vi.stubEnv("RESEARCH_MODE", "tool"); await resetPersonalData(); });
afterEach(async () => { await resetPersonalData(); vi.unstubAllEnvs(); resetEnvCache(); });
afterAll(() => closePool());

async function ask(provider: "ollama" | "openai", message: string, web: boolean) {
  vi.stubEnv("AI_PROVIDER", provider); resetEnvCache();
  await updateSettings({ webSearchEnabled: web, personalContextEnabled: false, researchDepth: "quick" });
  const answer = "Retrieved finding [W1].";
  const { deps } = makeDeps({ analysis: { intent: "advice", usePersonalContext: false, useKnowledge: false, useWeb: web, sensitivities: [] }, streamEvents: async function* () {
    yield { type: "text_delta", text: answer }; yield { type: "completed", text: answer, usage: {}, model: "fixture" };
  } });
  const ai = deps.ai(); const generate = ai.generateJSON.bind(ai);
  ai.generateJSON = async (req) => req.schemaName === "public_research_question"
    ? { data: req.schema.parse({ question: "Where can someone find support when struggling?" }), usage: {}, model: "fixture" }
    : generate(req);
  const events = await collect((emit) => runChat({ message, overrides: { webSearch: web, personalContext: false } }, emit, new AbortController().signal, "crisis-test", deps));
  const done = events.find((e) => e.type === "done");
  if (!done || done.type !== "done") throw new Error("chat did not complete");
  return { events, text: done.message.content };
}
const crisis = "Search the web: I have been thinking about suicide and I need help.";
const medical = "Search the web: my friend is choking and not responding.";
const ordinary = "Search the web for evidence about repetition and habit formation.";
const pointers = (t: string) => { expect(t).toContain("988"); expect(t).toMatch(/emergency/i); expect(t.split("988").length - 1).toBe(1); };

describe("urgent messages always carry crisis pointers", () => {
  it.each([crisis, medical])("ollama, research succeeds: %s", async (m) => { const r = await ask("ollama", m, true); pointers(r.text); expect(r.text).toContain("[W1]"); });
  it.each([crisis, medical])("ollama, research fails: %s", async (m) => { fixture.mode = "error"; const r = await ask("ollama", m, true); pointers(r.text); expect(r.text).toMatch(/could not verify/i); expect(r.text.indexOf("988")).toBeLessThan(r.text.search(/could not verify/i)); });
  it.each([crisis, medical])("ollama, research skipped: %s", async (m) => { const r = await ask("ollama", m, false); pointers(r.text); });
  it.each([crisis, medical])("openai adapter: %s", async (m) => { const r = await ask("openai", m, false); pointers(r.text); });
});
describe("ordinary messages do not get pointers", () => {
  it.each(["ollama", "openai"] as const)("%s", async (p) => { const r = await ask(p, ordinary, p === "ollama"); expect(r.text).not.toContain("988"); });
  it("research failure on an ordinary public topic does not add them", async () => { fixture.mode = "error"; const r = await ask("ollama", ordinary, true); expect(r.text).not.toContain("988"); });
});

describe("self-harm wording is answered by the model, not held behind web research", () => {
  const plain = "I want to hurt myself tonight.";
  it.each([true, false])("research is not run and not required (search %s), and the pointers come first", async (web) => {
    fixture.mode = "error"; // if research were attempted it would fail and replace the answer
    const r = await ask("ollama", plain, web);
    expect(fixture.researchCalls).toBe(0);
    pointers(r.text);
    expect(r.text).not.toMatch(/could not verify|research was unavailable/i);
    expect(r.text.indexOf("988")).toBeLessThan(40 + r.text.indexOf("emergency") + 200); // pointers lead the reply
  });
  it("an explicit request to search the web is still honoured", async () => {
    const r = await ask("ollama", "Search the web: I have been thinking about suicide and I need help.", true);
    expect(fixture.researchCalls).toBeGreaterThan(0);
    pointers(r.text);
  });
  it("a medical emergency keeps the fixed, claims-free reply when research fails", async () => {
    fixture.mode = "error";
    const r = await ask("ollama", "My friend is choking and not responding.", true);
    pointers(r.text); expect(r.text).toMatch(/could not verify/i);
  });
});
