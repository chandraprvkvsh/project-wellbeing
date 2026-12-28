import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvCache } from "@/server/config";
import { closePool, query } from "@/server/db";
import { runChat } from "@/server/orchestrator";
import { getSettings, updateSettings } from "@/server/settings";
import { collect, makeDeps } from "../helpers/chat-fakes";
import { resetPersonalData } from "../helpers/reset";

/**
 * Product contract: the advisor is web research + skills. With DEFAULT settings (no env overrides, no saved Settings, no
 * per-request overrides) a factual question is researched on the web, the matching skills are loaded, and neither RAG nor
 * embeddings are touched, for every provider adapter.
 */
const fixture = vi.hoisted(() => ({ tools: [] as string[], embedCalls: 0 }));
vi.mock("@/server/tools", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/tools")>();
  return {
    ...original,
    executeTool: vi.fn(async (ctx, call) => {
      fixture.tools.push(call.name);
      if (call.name !== "research_web") return original.executeTool(ctx, call);
      const url = "https://example.org/official-guidance";
      const e = ctx.ledger.add({ id: url, label: "", type: "WEB", source: { title: "Official guidance", url }, content: "Retrieved public finding.", relevance: 0.9, authority: 0.9, recency: 1, personalRelevance: 0, confidence: 0.8 });
      ctx.surfaced.push(e);
      ctx.hooks.onWebSources([{ url, title: "Official guidance", cited: true }]);
      return { ok: true, output: '{"as_of":"2026-10-19","partial":false}', summary: "retrieved" };
    }),
  };
});
vi.mock("@/server/ai/embeddings", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/ai/embeddings")>();
  const count = (v: unknown) => async () => { fixture.embedCalls++; return v as never; };
  return { ...original, embedTexts: count([]), embedQuery: count([]), embedAndStore: count(0) };
});

const KEYS = ["WEB_SEARCH_ENABLED", "RAG_ENABLED", "EMBEDDINGS_ENABLED", "OPENAI_EMBEDDING_MODEL", "RESEARCH_MODE", "SECURE_MODE", "ADVICE_REVIEW_ENABLED"];
const PROVIDERS = {
  ollama: { OLLAMA_MODEL: "example-model" },
  remote: { REMOTE_BASE_URL: "https://llm.example/v1", REMOTE_MODEL: "example-model", REMOTE_API_KEY: "synthetic-key" },
  openrouter: { OPENROUTER_API_KEY: "synthetic-key", OPENROUTER_MODEL: "example-model" },
  openai: { OPENAI_API_KEY: "synthetic-key", OPENAI_MODEL: "example-model" },
} as const;

async function useProvider(provider: keyof typeof PROVIDERS) {
  for (const k of KEYS) vi.stubEnv(k, undefined as never);
  for (const k of KEYS) delete process.env[k];
  vi.stubEnv("AI_PROVIDER", provider);
  for (const [k, v] of Object.entries(PROVIDERS[provider])) vi.stubEnv(k, v);
  resetEnvCache();
  await query("DELETE FROM preferences WHERE key = 'settings'"); // no saved Settings: pure defaults
}
beforeEach(async () => { fixture.tools = []; fixture.embedCalls = 0; await resetPersonalData(); });
afterEach(async () => { vi.unstubAllEnvs(); resetEnvCache(); await resetPersonalData(); });
afterAll(() => closePool());

function ask(provider: keyof typeof PROVIDERS, overrides?: { rag?: boolean }) {
  const { deps, state } = makeDeps({
    analysis: { intent: "factual", domains: ["finance"], usePersonalContext: false, useKnowledge: true, useWeb: false, timeSensitive: false },
    streamEvents: async function* (req) {
      const text = "Retrieved public finding [W1].";
      yield { type: "text_delta", text };
      yield { type: "completed", text, usage: {}, model: "fixture" };
      void req;
    },
  });
  const ai = deps.ai();
  const generate = ai.generateJSON.bind(ai);
  ai.generateJSON = async (req) => req.schemaName === "public_research_question"
    ? { data: req.schema.parse({ question: "How do savings account interest rates compare today?" }), usage: {}, model: "fixture" }
    : generate(req);
  return collect((emit) => runChat({ message: "What is the interest rate on a typical savings account?", overrides }, emit, new AbortController().signal, `default-${provider}`, deps)).then((events) => ({ events, state }));
}

describe("default settings: web research + skills, no RAG, no embeddings", () => {
  it.each(["ollama", "remote", "openrouter", "openai"] as const)("%s adapter: defaults enable web research and leave RAG/embeddings off", async (provider) => {
    await useProvider(provider);
    const s = await getSettings();
    expect(s.webSearchEnabled).toBe(true);
    expect(s.ragEnabled).toBe(false);
  });

  it.each(["ollama", "remote", "openrouter"] as const)("%s adapter: a factual question is researched on the web, skills load, RAG and embeddings are never called", async (provider) => {
    await useProvider(provider);
    const { events, state } = await ask(provider);
    // research is invoked (required for factual questions on these adapters)
    expect(fixture.tools.filter((t) => t === "research_web")).toHaveLength(1);
    expect(events.some((e) => e.type === "web_source")).toBe(true);
    // skills for the matching domain are loaded into the answer instructions
    expect(state.lastInstructions).toContain("# Money decisions");
    expect(state.lastInstructions).toContain("# Life planning");
    expect(state.lastInstructions).toContain("# Research and verify a claim");
    expect(state.lastInstructions).not.toContain("# Relationships and boundaries");
    // the app already ran the research, so the model must not be told to call a tool it is not offered
    expect((state.lastStreamRequest?.tools ?? []).map((t) => t.name)).not.toContain("research_web");
    expect(state.lastInstructions).not.toContain("research_web");
    // no RAG path: retrieval never called, library tools never offered, library prompt never loaded
    expect(state.calls.rag ?? 0).toBe(0);
    const offered = (state.lastStreamRequest?.tools ?? []).map((t) => t.name);
    expect(offered).not.toContain("search_knowledge");
    expect(offered).not.toContain("retrieve_source");
    expect(state.lastInstructions).not.toContain("Knowledge library (EXTERNAL KNOWLEDGE)");
    expect(state.lastInstructions).not.toMatch(/library passages|search_knowledge/);
    // no embedding code path
    expect(fixture.embedCalls).toBe(0);
    expect(fixture.tools).not.toContain("search_knowledge");
    expect(events.some((e) => e.type === "done")).toBe(true);
  });

  it("openai adapter: the library tools are not offered to the model unless the library is switched on", async () => {
    await useProvider("openai");
    const { state } = await ask("openai");
    const offered = (state.lastStreamRequest?.tools ?? []).map((t) => t.name);
    expect(offered).toContain("research_web");
    expect(offered).not.toContain("search_knowledge");
    expect(offered).not.toContain("retrieve_source");
    expect(state.calls.rag ?? 0).toBe(0);
    expect(fixture.embedCalls).toBe(0);
  });

  it("the saved Settings switch (openai adapter) is the only way RAG is reached", async () => {
    await useProvider("openai");
    await updateSettings({ ragEnabled: true });
    const { state } = await ask("openai");
    expect(state.calls.rag).toBeGreaterThan(0);
    expect((state.lastStreamRequest?.tools ?? []).map((t) => t.name)).toContain("search_knowledge");
  });

  it("a per-request override cannot switch the library on against the saved setting", async () => {
    // the browser sends rag:true before its settings have loaded; that must not defeat the default-off library
    await useProvider("openai");
    const { state } = await ask("openai", { rag: true });
    expect(state.calls.rag ?? 0).toBe(0);
    expect((state.lastStreamRequest?.tools ?? []).map((t) => t.name)).not.toContain("search_knowledge");
  });

  it("a per-request override can still switch an enabled library off", async () => {
    await useProvider("openai");
    await updateSettings({ ragEnabled: true });
    const { state } = await ask("openai", { rag: false });
    expect(state.calls.rag ?? 0).toBe(0);
  });

  it("the library cannot be switched on for adapters that do not support it", async () => {
    await useProvider("remote");
    const { state } = await ask("remote", { rag: true });
    expect(state.calls.rag ?? 0).toBe(0);
  });
});
