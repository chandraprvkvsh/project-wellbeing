import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatStreamEvent } from "@/shared/types";
import { AppError, AI_UNAVAILABLE_MESSAGE } from "@/server/errors";
import { closePool, queryRows } from "@/server/db";
import { runChat } from "@/server/orchestrator";
import { createConversation, getConversationWithMessages, getMessages, updateConversation } from "@/server/conversations";
import { defaultSettings, updateSettings } from "@/server/settings";
import { resetEnvCache } from "@/server/config";
import { collect, evidence, makeDeps, type FakeOptions } from "../helpers/chat-fakes";

beforeAll(() => updateSettings(defaultSettings()));
afterAll(async () => { await updateSettings(defaultSettings()); await closePool(); });

/** Runs `fn` with the legacy hosted web_search mode (RESEARCH_MODE=hosted). */
async function inHostedMode<T>(fn: () => Promise<T>): Promise<T> {
  process.env.RESEARCH_MODE = "hosted";
  resetEnvCache();
  try {
    return await fn();
  } finally {
    delete process.env.RESEARCH_MODE;
    resetEnvCache();
  }
}

const types = (evs: ChatStreamEvent[]) => evs.map((e) => e.type);
const run = (input: Parameters<typeof runChat>[0], opts: FakeOptions = {}, signal = new AbortController().signal) => {
  const { deps, state } = makeDeps(opts);
  return collect((emit) => runChat(input, emit, signal, "req-test", deps)).then((events) => ({ events, state }));
};

describe("runChat pipeline (fake AI + fake retrieval modules, real DB)", () => {
  it("emits events in contract order, persists both messages, and survives reload", async () => {
    const { events, state } = await run({ message: "Should I quit my job to start a company?" });
    const t = types(events);
    expect(t[0]).toBe("meta");
    const order = ["meta", "analysis", "evidence", "delta", "why", "done", "title"];
    let last = -1;
    for (const k of order) { const i = t.indexOf(k as never); expect(i, k).toBeGreaterThan(last); last = i; }
    expect(t.indexOf("done")).toBeLessThan(t.lastIndexOf("title"));
    expect(t.indexOf("analysis")).toBeLessThan(t.indexOf("evidence"));

    const meta = events[0] as Extract<ChatStreamEvent, { type: "meta" }>;
    const done = events.find((e) => e.type === "done") as Extract<ChatStreamEvent, { type: "done" }>;
    expect(done.message.content).toBe("Here is a thoughtful answer with a citation [K1].");
    expect(done.message.id).toBe(meta.assistantMessageId);
    expect(done.message.metadata.evidence?.map((e) => e.label).sort()).toEqual(expect.arrayContaining(["K1", "M1", "P1", "C1"]));
    expect(done.message.metadata.why?.summaryLines.length).toBeGreaterThan(0);
    expect(done.message.metadata.model).toBe("fake-model");

    // the evidence was handed to the model, labelled and source-typed
    expect(state.lastInstructions).toContain("[P1]");
    expect(state.lastInstructions).toContain("LOCAL DATA");
    expect(state.lastInstructions).toContain("Synthetic survey crews record river depth");
    expect(state.lastInstructions).toContain("savings runway");

    const reloaded = await getConversationWithMessages(meta.conversationId);
    expect(reloaded!.messages.map((m) => [m.role, m.status])).toEqual([["user", "complete"], ["assistant", "complete"]]);
    expect(reloaded!.conversation.title).toBe("A Fake Title");
    const logs = await queryRows("SELECT * FROM retrieval_logs WHERE message_id = $1", [meta.assistantMessageId]);
    expect(logs).toHaveLength(1);
  });

  it("skips retrieval and the analysis LLM for trivial messages", async () => {
    const { events, state } = await run({ message: "thanks!" });
    expect(types(events)).toContain("done");
    expect(state.calls.rag).toBeUndefined();
    expect(state.calls.life).toBeUndefined();
    expect(state.calls.memories).toBeUndefined();
    expect(state.calls.generateJSON).toBeUndefined();
    expect(state.lastInstructions).toContain("No personal context");
  });

  it("does not inject personal context for a generic question (usePersonalContext=false)", async () => {
    const { state, events } = await run({ message: "What does Stoicism say about things outside our control?" }, { analysis: { intent: "learning", domains: ["philosophy"], usePersonalContext: false } });
    expect(state.calls.life).toBeUndefined();
    expect(state.calls.memories).toBeUndefined();
    expect(state.calls.convs).toBeUndefined();
    expect(state.calls.rag).toBe(1);
    expect(state.lastInstructions).not.toContain("savings runway");
    expect(state.lastInstructions).not.toContain("build a company");
    expect(events.some((e) => e.type === "done")).toBe(true);
  });

  it("respects the personalContext override (off) while keeping knowledge", async () => {
    const { state } = await run({ message: "Should I change careers?", overrides: { personalContext: false } });
    expect(state.calls.life).toBeUndefined();
    expect(state.calls.convs).toBeUndefined();
    expect(state.calls.rag).toBe(1);
  });

  it("degrades gracefully when knowledge retrieval fails", async () => {
    const { events, state } = await run({ message: "Should I change careers?" }, { ragThrows: true });
    const warn = events.find((e) => e.type === "warning") as Extract<ChatStreamEvent, { type: "warning" }>;
    expect(warn.code).toBe("knowledge_failed");
    const done = events.find((e) => e.type === "done") as Extract<ChatStreamEvent, { type: "done" }>;
    expect(done.message.status).toBe("complete");
    expect(done.message.metadata.degraded).toContain("knowledge");
    expect(state.lastInstructions).toContain("unavailable");
  });

  it("returns the exact AI-unavailable message, saves an error message and keeps the user message", async () => {
    const { events } = await run({ message: "Hello advisor, what should I focus on?" }, { failStream: new AppError("ai_unavailable", "x") });
    const err = events.find((e) => e.type === "error") as Extract<ChatStreamEvent, { type: "error" }>;
    expect(err.message).toBe(AI_UNAVAILABLE_MESSAGE);
    expect(err.message).toBe("AI service unavailable. Your local conversations and data are safe.");
    const meta = events[0] as Extract<ChatStreamEvent, { type: "meta" }>;
    const msgs = await getMessages(meta.conversationId);
    expect(msgs.map((m) => [m.role, m.status])).toEqual([["user", "complete"], ["assistant", "error"]]);
    expect(msgs[1].metadata.error?.code).toBe("ai_unavailable");
  });

  it("marks the reply cancelled but keeps partial text when the client aborts", async () => {
    const ac = new AbortController();
    const { events } = await run({ message: "Tell me something long about habits" }, {
      streamEvents: async function* () {
        yield { type: "text_delta", text: "Partial answer so far" };
        ac.abort();
        throw new AppError("bad_request", "Request cancelled.");
      },
    }, ac.signal);
    expect(events.some((e) => e.type === "error")).toBe(false);
    const meta = events[0] as Extract<ChatStreamEvent, { type: "meta" }>;
    const msgs = await getMessages(meta.conversationId);
    expect(msgs[1]).toMatchObject({ status: "cancelled", content: "Partial answer so far" });
  });

  it("regenerates: replaces the last assistant reply without duplicating the user message", async () => {
    const first = await run({ message: "How do I become more disciplined?" }, { answer: ["First answer."] });
    const meta = first.events[0] as Extract<ChatStreamEvent, { type: "meta" }>;
    const second = await run({ conversationId: meta.conversationId, message: "", regenerate: true }, { answer: ["Second answer."] });
    const meta2 = second.events[0] as Extract<ChatStreamEvent, { type: "meta" }>;
    expect(meta2.userMessageId).toBe(meta.userMessageId);
    expect(meta2.assistantMessageId).not.toBe(meta.assistantMessageId);
    const msgs = await getMessages(meta.conversationId);
    expect(msgs.map((m) => [m.role, m.content])).toEqual([["user", "How do I become more disciplined?"], ["assistant", "Second answer."]]);
    expect(second.state.extractCalls).toBe(0); // no duplicate memory extraction on regenerate
  });

  it("continues an existing conversation and does not regenerate the title when the user renamed it", async () => {
    const c = await createConversation("My manual title");
    const { state, events } = await run({ conversationId: c.id, message: "What should I focus on this week?" });
    expect(state.titleCalls).toBe(0);
    expect(events.some((e) => e.type === "title")).toBe(false);
    const c2 = await createConversation();
    await updateConversation(c2.id, { title: "Renamed by user" });
    const r2 = await run({ conversationId: c2.id, message: "And what about next month?" });
    expect(r2.state.titleCalls).toBe(0);
  });

  it("falls back to a deterministic title when title generation returns nothing", async () => {
    const { events } = await run({ message: "Help me think through a difficult career decision" }, { title: null });
    const t = events.find((e) => e.type === "title") as Extract<ChatStreamEvent, { type: "title" }>;
    expect(t.title).toContain("Help me think");
  });

  it("runs tools through the loop, emits tool events and logs tool_calls", async () => {
    const { events } = await run({ message: "If I save 1000 a month at 7% for 10 years, how much is that?" }, {
      streamEvents: async function* (req) {
        const r = await req.executeTool!({ id: "call_1", name: "calculate", rawArguments: JSON.stringify({ expression: "1000*12*10" }) });
        expect(JSON.parse(r.output).result).toBe(120000);
        const bad = await req.executeTool!({ id: "call_2", name: "calculate", rawArguments: JSON.stringify({ expression: "process.exit(1)" }) });
        expect(bad.ok).toBe(false);
        yield { type: "tool_start", id: "call_1", name: "calculate", rawArguments: "{}" };
        yield { type: "tool_end", id: "call_1", name: "calculate", ok: true, summary: "1000*12*10 = 120000", latencyMs: 1 };
        yield { type: "text_delta", text: "About 120,000 before growth." };
        yield { type: "completed", text: "x", usage: {}, model: "fake" };
      },
    });
    expect(events.filter((e) => e.type === "tool").map((e) => (e as never as { tool: { status: string } }).tool.status)).toEqual(["running", "ok"]);
    const meta = events[0] as Extract<ChatStreamEvent, { type: "meta" }>;
    const rows = await queryRows<{ tool_name: string; status: string }>("SELECT tool_name, status FROM tool_calls WHERE message_id = $1 ORDER BY created_at", [meta.assistantMessageId]);
    expect(rows.map((r) => r.status).sort()).toEqual(["error", "ok"]);
    const done = events.find((e) => e.type === "done") as Extract<ChatStreamEvent, { type: "done" }>;
    expect(done.message.metadata.toolActivity?.[0]).toMatchObject({ name: "calculate", status: "ok" });
  });

  it("records web research: tool activity, cited sources, web_research_logs, W labels", async () => {
    const { events } = await run({ message: "What has changed recently in habit research?" }, {
      analysis: { useWeb: true, timeSensitive: true, intent: "learning", usePersonalContext: false },
      streamEvents: async function* () {
        yield { type: "web_search", status: "searching" };
        yield { type: "web_search", status: "completed", query: "habit formation research 2026" };
        yield { type: "web_sources", sources: [{ url: "https://example.org/a", title: "example.org", domain: "example.org", query: "habit formation research 2026" }] };
        yield { type: "text_delta", text: "New studies show X ([Example](https://example.org/a))." };
        yield { type: "web_sources", sources: [{ url: "https://example.org/a", title: "A Study", domain: "example.org", cited: true, query: "habit formation research 2026" }] };
        yield { type: "completed", text: "", usage: {}, model: "fake" };
      },
    });
    const ws = events.filter((e) => e.type === "web_source");
    expect(ws).toHaveLength(2);
    const done = events.find((e) => e.type === "done") as Extract<ChatStreamEvent, { type: "done" }>;
    expect(done.message.metadata.webSources).toEqual([expect.objectContaining({ url: "https://example.org/a", title: "A Study", cited: true })]);
    expect(done.message.metadata.evidence?.some((e) => e.type === "WEB" && e.label === "W1")).toBe(true);
    expect(done.message.metadata.toolActivity?.some((t) => t.name === "web_search" && t.status === "ok")).toBe(true);
    const rows = await queryRows("SELECT query FROM web_research_logs WHERE message_id = $1", [done.message.id]);
    expect(rows).toHaveLength(1);
    expect(events.some((e) => e.type === "status" && e.stage === "researching")).toBe(true);
  });

  it("[hosted mode] retries without web search when the web request is rejected", async () => inHostedMode(async () => {
    let n = 0;
    const { events, state } = await run({ message: "What is the latest on the topic of Stoicism?" }, {
      analysis: { useWeb: true },
      streamEvents: async function* (req) {
        n++;
        if (req.webSearch) throw new AppError("bad_request", "web search rejected");
        yield { type: "text_delta", text: "Answer from local knowledge." };
        yield { type: "completed", text: "", usage: {}, model: "fake" };
      },
    });
    expect(n).toBe(2);
    expect(state.lastStreamRequest?.webSearch).toBe(false);
    expect(events.some((e) => e.type === "warning" && e.code === "web_search_failed")).toBe(true);
    expect(events.some((e) => e.type === "done")).toBe(true);
  }));

  it("[tool mode, default] offers research_web (never the hosted tool) when web research is allowed", async () => {
    const r = await run({ message: "Should I change careers?" });
    expect(r.state.lastStreamRequest?.webSearch).toBe(false);
    expect(r.state.lastStreamRequest?.tools?.map((t) => t.name)).toContain("research_web");
    expect((r.state.lastStreamRequest?.maxToolRounds ?? 0)).toBeGreaterThanOrEqual(6);
    await updateSettings({ webSearchEnabled: false });
    try {
      const off = await run({ message: "Search the web for latest news" }, { analysis: { useWeb: true } });
      expect(off.state.lastStreamRequest?.tools?.map((t) => t.name)).not.toContain("research_web");
      expect(off.state.lastStreamRequest?.webSearch).toBe(false);
    } finally {
      await updateSettings({ webSearchEnabled: true });
    }
  });

  it("[hosted mode] only offers the web tool when the analysis or an explicit cue calls for it (cost control)", async () => inHostedMode(async () => {
    const plain = await run({ message: "Should I change careers?" });
    expect(plain.state.lastStreamRequest?.webSearch).toBe(false);
    const flagged = await run({ message: "Should I change careers?" }, { analysis: { useWeb: true } });
    expect(flagged.state.lastStreamRequest?.webSearch).toBe(true);
    const cue = await run({ message: "Please search the web for how career changers fare" });
    expect(cue.state.lastStreamRequest?.webSearch).toBe(true);
    await updateSettings({ webSearchEnabled: false });
    try {
      const off = await run({ message: "Search the web for latest news" }, { analysis: { useWeb: true } });
      expect(off.state.lastStreamRequest?.webSearch).toBe(false);
    } finally {
      await updateSettings({ webSearchEnabled: true });
    }
  }));

  it("honours settings: web search disabled ⇒ tool not offered; debug mode ⇒ debug event", async () => {
    await updateSettings({ webSearchEnabled: false, debugMode: true });
    try {
      const { events, state } = await run({ message: "Should I change careers?" });
      expect(state.lastStreamRequest?.webSearch).toBe(false);
      expect(state.lastInstructions).toContain("Web search is not available");
      const dbg = events.find((e) => e.type === "debug") as Extract<ChatStreamEvent, { type: "debug" }> | undefined;
      expect(dbg).toBeDefined();
      expect(dbg!.debug.candidates.length).toBeGreaterThan(0);
      expect(dbg!.debug.candidates.some((c) => c.selected)).toBe(true);
      expect(dbg!.debug.route.domains).toContain("career");
      expect(dbg!.debug.latencyMs.total).toBeGreaterThan(0);
    } finally {
      await updateSettings({ webSearchEnabled: true, debugMode: false });
    }
  });

  it("persists memory candidates on the assistant message and emits them last", async () => {
    const { events } = await run({ message: "I'm planning to move to Berlin in March" }, { candidates: 2 });
    const mc = events.find((e) => e.type === "memory_candidates") as Extract<ChatStreamEvent, { type: "memory_candidates" }>;
    expect(mc.candidates).toHaveLength(2);
    const meta = events[0] as Extract<ChatStreamEvent, { type: "meta" }>;
    const msgs = await getMessages(meta.conversationId);
    expect(msgs[1].metadata.memoryCandidates).toHaveLength(2);
    expect(events.findIndex((e) => e.type === "done")).toBeLessThan(events.findIndex((e) => e.type === "memory_candidates"));
  });

  it("validates input", async () => {
    await expect(run({ message: "   " })).rejects.toMatchObject({ code: "validation_failed" });
    await expect(run({ message: "", regenerate: true })).rejects.toMatchObject({ code: "bad_request" });
    await expect(run({ conversationId: "00000000-0000-0000-0000-00000000dead", message: "hi" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("analysis falls back to heuristics if the analysis call fails, and chat still works", async () => {
    const { deps, state } = makeDeps();
    const base = deps.ai();
    deps.ai = () => ({ ...base, generateJSON: async () => { throw new AppError("ai_unavailable", "down"); }, stream: base.stream.bind(base), generateText: base.generateText.bind(base), name: "x" });
    const events = await collect((emit) => runChat({ message: "Should I quit my job to focus on my startup?" }, emit, new AbortController().signal, "r", deps));
    const analysis = events.find((e) => e.type === "analysis") as Extract<ChatStreamEvent, { type: "analysis" }>;
    expect(analysis.analysis.domains).toEqual(expect.arrayContaining(["career", "business"]));
    expect(events.some((e) => e.type === "done")).toBe(true);
    expect(state.calls.rag).toBe(1);
  });
});

void evidence;
it('shows and persists a memory-extraction failure without losing the completed answer or original message', async () => {
 await updateSettings({memoryEnabled:true,webSearchEnabled:false});
 const {deps}=makeDeps();deps.memory.extractMemoryCandidates=async()=>({saved:[],candidates:[],superseded:[],failed:true});
 const events=await collect(emit=>runChat({message:'Remember my current work schedule.',overrides:{webSearch:false}},emit,new AbortController().signal,'memory-failure-fixture',deps));
 expect(events.some(e=>e.type==='done')).toBe(true);
 expect(events.some(e=>e.type==='warning'&&e.code==='memory_save_failed')).toBe(true);
 const meta=events.find(e=>e.type==='meta');if(meta?.type!=='meta')throw Error('missing metadata');
 const stored=await getMessages(meta.conversationId);
 expect(stored.find(m=>m.role==='user')?.content).toContain('current work schedule');
 expect(stored.find(m=>m.role==='assistant')?.metadata.degraded).toContain('memory_save_failed');
});
