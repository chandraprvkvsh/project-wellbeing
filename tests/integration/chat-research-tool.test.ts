import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { ChatStreamEvent, EvidenceItem } from "@/shared/types";
import type { AIProvider, StreamEvent, StreamRequest } from "@/server/ai/provider";
import { closePool, queryRows } from "@/server/db";
import { runChat } from "@/server/orchestrator";
import { updateSettings } from "@/server/settings";
import { clearResearchCache } from "@/server/research";
import { collect, makeDeps } from "../helpers/chat-fakes";
import { makeResearchAI, type FakeResearchOptions } from "../helpers/research-fakes";

afterAll(() => closePool());
beforeEach(async () => {
  clearResearchCache();
  await updateSettings({ webSearchEnabled: true, researchDepth: "auto" });
});

/** Chat deps whose model "decides" to call research_web, then answers using the dossier labels. */
function setup(research: FakeResearchOptions = {}, callArgs: Record<string, unknown> = { question: "How has startup funding changed in 2026?", depth: "deep" }) {
  const { deps, state } = makeDeps({ analysis: { useWeb: true, timeSensitive: true }, knowledge: [], life: [], memories: [] });
  const r = makeResearchAI(research);
  const base = deps.ai();
  let toolOutput: Record<string, unknown> | null = null;
  const provider: AIProvider = {
    ...base,
    async generateJSON(req) {
      return req.schemaName.startsWith("research_") ? r.ai.generateJSON(req) : base.generateJSON(req);
    },
    searchWeb: (req) => r.ai.searchWeb!(req),
    async *stream(req: StreamRequest): AsyncGenerator<StreamEvent> {
      state.lastStreamRequest = req;
      const id = "call_1";
      yield { type: "tool_start", id, name: "research_web", rawArguments: JSON.stringify(callArgs) };
      const res = await req.executeTool!({ id, name: "research_web", rawArguments: JSON.stringify(callArgs) });
      yield { type: "tool_end", id, name: "research_web", ok: res.ok, summary: res.summary, latencyMs: 1 };
      toolOutput = JSON.parse(res.output);
      const first = (toolOutput as { sources?: Array<{ label: string }> }).sources?.[0]?.label;
      const text = res.ok ? `Funding is down [${first}]. ` : "I could not check the web, so this is from general knowledge.";
      yield { type: "text_delta", text };
      yield { type: "completed", text, usage: {}, model: "fake" };
    },
  };
  return { deps: { ...deps, ai: () => provider }, state, research: r.state, toolOutput: () => toolOutput };
}

const go = async (s: ReturnType<typeof setup>, overrides?: Record<string, boolean>) =>
  collect((emit) => runChat({ message: "Should I leave my job to start a company given the current funding climate?", overrides }, emit, new AbortController().signal, "req-r", s.deps));

describe("research_web inside the chat pipeline", () => {
  it("offers research_web (not hosted search); streams progress, web sources, and WEB evidence that [W#] maps to", async () => {
    const s = setup();
    const events = await go(s);
    expect(s.state.lastStreamRequest?.webSearch).toBe(false);
    expect(s.state.lastStreamRequest?.tools?.map((t) => t.name)).toContain("research_web");

    const toolEvents = events.filter((e): e is Extract<ChatStreamEvent, { type: "tool" }> => e.type === "tool" && e.tool.name === "research_web");
    const summaries = toolEvents.map((e) => e.tool.summary).filter(Boolean) as string[];
    expect(summaries).toEqual(expect.arrayContaining(["Planning searches…", "Searching 4 angles in parallel…", "Checking for gaps…"]));
    expect(summaries.some((x) => /Cross-checking \d+ sources/.test(x))).toBe(true);
    expect(toolEvents[0].tool.status).toBe("running");
    expect(toolEvents[toolEvents.length - 1].tool.status).toBe("ok");
    expect(events.some((e) => e.type === "status" && e.stage === "researching")).toBe(true);

    const webs = events.filter((e): e is Extract<ChatStreamEvent, { type: "web_source" }> => e.type === "web_source");
    expect(webs.length).toBe(2);
    expect(webs.every((w) => w.source.cited === true)).toBe(true);

    const done = events.find((e): e is Extract<ChatStreamEvent, { type: "done" }> => e.type === "done")!;
    const ev: EvidenceItem[] = done.message.metadata.evidence ?? [];
    const web = ev.filter((e) => e.type === "WEB");
    expect(web.map((w) => w.label)).toEqual(["W1", "W2"]);
    expect(done.message.content).toMatch(/\[W1\]/);
    expect(done.message.metadata.webSources).toHaveLength(2);
    expect(done.message.metadata.toolActivity?.some((t) => t.name === "research_web" && t.status === "ok")).toBe(true);
    // the model's tool output carried the same labels
    const out = s.toolOutput() as { sources: Array<{ label: string }>; claims: Array<{ cite: string[] }> };
    expect(out.sources.map((x) => x.label)).toEqual(["W1", "W2"]);
    for (const c of out.claims) for (const l of c.cite) expect(web.map((w) => w.label)).toContain(l);
    // why-this-answer sees the web research
    expect(done.message.metadata.why?.web.length).toBeGreaterThan(0);
  });

  it("logs the call to tool_calls and each executed query to web_research_logs", async () => {
    const s = setup();
    const events = await go(s);
    const meta = events.find((e): e is Extract<ChatStreamEvent, { type: "meta" }> => e.type === "meta")!;
    const calls = await queryRows<{ tool_name: string; status: string; arguments: { depth: string } }>("SELECT tool_name, status, arguments FROM tool_calls WHERE message_id = $1", [meta.assistantMessageId]);
    expect(calls.find((c) => c.tool_name === "research_web")).toMatchObject({ status: "ok" });
    const logs = await queryRows<{ query: string; status: string }>("SELECT query, status FROM web_research_logs WHERE message_id = $1", [meta.assistantMessageId]);
    expect(logs.length).toBe(4);
    expect(logs.every((l) => l.status === "ok")).toBe(true);
  });

  it("settings.researchDepth overrides the model's choice (quick ⇒ 2 queries, no reflection)", async () => {
    await updateSettings({ researchDepth: "quick" });
    const s = setup();
    await go(s);
    expect(s.research.searches).toHaveLength(2);
    expect(s.research.reflects).toBe(0);
  });

  it("is not offered when web search is disabled (setting or per-request override)", async () => {
    const s = setup();
    await go(s, { webSearch: false });
    expect(s.state.lastStreamRequest?.tools?.map((t) => t.name)).not.toContain("research_web");
    await updateSettings({ webSearchEnabled: false });
    const s2 = setup();
    await go(s2);
    expect(s2.state.lastStreamRequest?.tools?.map((t) => t.name)).not.toContain("research_web");
  });

  it("degrades gracefully when every search fails: tool shows an error, the answer still completes", async () => {
    const s = setup({ failQueries: () => true });
    const events = await go(s);
    const last = events.filter((e): e is Extract<ChatStreamEvent, { type: "tool" }> => e.type === "tool" && e.tool.name === "research_web").pop()!;
    expect(last.tool.status).toBe("error");
    const done = events.find((e) => e.type === "done");
    expect(done).toBeTruthy();
    expect(events.some((e) => e.type === "error")).toBe(false);
    const meta = events.find((e): e is Extract<ChatStreamEvent, { type: "meta" }> => e.type === "meta")!;
    const logs = await queryRows<{ status: string }>("SELECT status FROM web_research_logs WHERE message_id = $1", [meta.assistantMessageId]);
    expect(logs[0].status).toBe("error");
  });

  it("the composed instructions teach tool-mode research (labels from the dossier, privacy, as-of date)", async () => {
    const s = setup();
    await go(s);
    const ins = s.state.lastStreamRequest!.instructions!;
    expect(ins).toContain("research_web");
    expect(ins).toMatch(/Never put private details/);
    expect(ins).toMatch(/as-of date/i);
    expect(ins).toMatch(/Bringing everything together/);
    expect(ins).not.toMatch(/do not invent `\[W1\]`/);
  });
});
