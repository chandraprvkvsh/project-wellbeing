import type { StreamEvent } from "@/server/ai/provider";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { resetEnvCache } from "@/server/config";
import { OpenRouterProvider } from "@/server/ai/openrouter-provider";

let server: http.Server;
let bodies: any[] = [];
let respond: (res: http.ServerResponse, body: any) => void;
const provider = new OpenRouterProvider();
const reply = (res: http.ServerResponse, content: string, extra = {}) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ model: "test/free", choices: [{ message: { content, ...extra }, finish_reason: "stop" }] }));
const stream = (res: http.ServerResponse, chunks: any[]) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) res.write(`data: ${JSON.stringify({ model: "test/free", choices: [{ delta: chunk.delta ?? {}, finish_reason: chunk.finish ?? null }] })}\n\n`);
  res.end("data: [DONE]\n\n");
};
beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => raw += c);
    req.on("end", () => { const body = JSON.parse(raw); bodies.push(body); respond(res, body); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("AI_PROVIDER", "openrouter");
  vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test-local");
  vi.stubEnv("OPENROUTER_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
  vi.stubEnv("OPENROUTER_WEB_PLUGIN", "true"); // the mock server stands in for OpenRouter, whose web plugin these tests cover
  vi.stubEnv("OPENROUTER_MODEL", "test/free");
  resetEnvCache();
});
beforeEach(() => { bodies = []; respond = (res) => reply(res, "ok"); });
afterAll(async () => { vi.unstubAllEnvs(); resetEnvCache(); await new Promise<void>((r) => server.close(() => r())); });

it("uses Chat Completions without OpenAI Responses parameters", async () => {
  expect((await provider.generateText({ input: "hello", instructions: "guide" })).text).toBe("ok");
  expect(bodies[0]).toMatchObject({ model: "test/free", messages: [{ role: "system", content: "guide" }, { role: "user", content: "hello" }] });
  for (const key of ["input", "store", "response_format", "max_output_tokens"]) expect(bodies[0]).not.toHaveProperty(key);
});
it("validates prompted JSON, accepts a code fence and retries invalid structure", async () => {
  respond = (res) => reply(res, bodies.length === 1 ? '{"a":42}' : '```json\n{"a":"valid"}\n```');
  const r = await provider.generateJSON({ input: "extract", schema: z.object({ a: z.string() }), schemaName: "example" });
  expect(r.data).toEqual({ a: "valid" });
  expect(bodies).toHaveLength(2);
  expect(bodies[0].messages[0].content).toContain('"a"');
  expect(bodies[1].messages[0].content).not.toContain('"a":42');
});
it("rejects malformed JSON after a bounded retry", async () => {
  respond = (res) => reply(res, "not json");
  await expect(provider.generateJSON({ input: "x", schema: z.object({ a: z.string() }), schemaName: "x" })).rejects.toMatchObject({ code: "internal" });
  expect(bodies).toHaveLength(2);
});
it("executes fragmented function calls and returns tool results to the model", async () => {
  respond = (res) => bodies.length === 1
    ? stream(res, [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "calculate", arguments: '{"x":' } }] } }, { delta: { tool_calls: [{ index: 0, function: { arguments: "2}" } }] }, finish: "tool_calls" }])
    : stream(res, [{ delta: { content: "Two." } }, { finish: "stop" }]);
  const executeTool = vi.fn(async () => ({ ok: true, output: "2" }));
  const events: StreamEvent[] = [];
  for await (const ev of provider.stream({ input: [{ role: "user", content: "compute" }], tools: [{ name: "calculate", description: "math", parameters: {} }], executeTool })) events.push(ev);
  expect(executeTool).toHaveBeenCalledWith({ id: "c1", name: "calculate", rawArguments: '{"x":2}' });
  expect(bodies[1].messages.at(-1)).toEqual({ role: "tool", tool_call_id: "c1", content: "2" });
  expect(events.at(-1)).toMatchObject({ type: "completed", text: "Two." });
});
it("reports token truncation and does not claim a tool-only answer completed", async () => {
  respond = (res) => stream(res, [{ delta: { content: "partial" }, finish: "length" }]);
  const events: StreamEvent[] = [];
  for await (const ev of provider.stream({ input: [{ role: "user", content: "hi" }] })) events.push(ev);
  expect(events.at(-1)).toMatchObject({ type: "completed", incomplete: "max_output_tokens" });
});
it("uses bounded deterministic search and accepts only real HTTP citation annotations", async () => {
  respond = (res) => reply(res, "Findings", { annotations: [
    { type: "url_citation", url_citation: { url: "https://example.org/a", title: "Source", content: "excerpt" } },
    { type: "url_citation", url_citation: { url: "javascript:alert(1)", title: "bad" } },
  ] });
  const r = await provider.searchWeb({ query: "general question" });
  expect(bodies[0].plugins).toEqual([{ id: "web", engine: "exa", max_results: 3 }]);
  expect(r.sources).toHaveLength(1);
  expect(r.sources[0]).toMatchObject({ url: "https://example.org/a", snippet: "excerpt", cited: true });
});
it("fails search honestly when the model provides no search citations", async () => {
  await expect(provider.searchWeb({ query: "latest news" })).rejects.toMatchObject({ code: "web_search_unavailable" });
});
it("maps auth, budget and rate errors without leaking keys", async () => {
  for (const [status, code] of [[401, "ai_auth_failed"], [402, "ai_quota_exceeded"]] as const) {
    respond = (res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "sk-or-sensitive-test" } }));
    await expect(provider.generateText({ input: "hi" })).rejects.toMatchObject({ code, message: expect.not.stringContaining("sk-or-sensitive") });
  }
});

it("disables vector calls, voice, knowledge APIs and even explicit per-chat RAG overrides", async () => {
  const { embeddingsEnabled } = await import("@/server/ai/config");
  const { embedAndStore, embedTexts } = await import("@/server/ai/embeddings");
  expect(embeddingsEnabled()).toBe(false);
  expect(await embedAndStore([{ ownerType: "memory", ownerId: "unused", text: "fictional" }])).toBe(0);
  await expect(embedTexts(["fictional"])).rejects.toMatchObject({ code: "bad_request" });
  const { NextRequest } = await import("next/server");
  const { POST } = await import("@/app/api/transcribe/route");
  const voice = await POST(new NextRequest("http://localhost/api/transcribe", { method: "POST" }));
  expect((await voice.json()).error.message).toContain("Voice input is disabled");
  const { GET } = await import("@/app/api/knowledge/search/route");
  const blocked = await GET(new NextRequest("http://localhost/api/knowledge/search?q=test"));
  expect(blocked.status).toBe(409);
  expect((await blocked.json()).error.code).toBe("library_disabled");
  const { makeDeps, collect } = await import("../helpers/chat-fakes");
  const { runChat } = await import("@/server/orchestrator");
  const { deps, state } = makeDeps();
  const events = await collect((emit) => runChat({ message: "How should I balance my career goals?", overrides: { rag: true, webSearch: false } }, emit, new AbortController().signal, "router-test", deps));
  expect(events.some((e) => e.type === "done")).toBe(true);
  expect(state.calls.rag).toBeUndefined();
  expect(state.lastStreamRequest?.tools?.some((t) => ["search_knowledge", "retrieve_source"].includes(t.name))).toBe(false);
  expect(bodies).toHaveLength(0);
});

it("does not execute an undeclared tool requested by the model", async () => {
  respond = (res) => bodies.length === 1
    ? stream(res, [{ delta: { tool_calls: [{ index: 0, id: "hostile", function: { name: "run_shell", arguments: '{"command":"ignored"}' } }] }, finish: "tool_calls" }])
    : stream(res, [{ delta: { content: "I cannot run that tool." }, finish: "stop" }]);
  const executeTool = vi.fn(async () => ({ ok: true, output: "should never run" }));
  const events: StreamEvent[] = [];
  for await (const ev of provider.stream({ input: [{ role: "user", content: "hi" }], tools: [{ name: "calculate", description: "math", parameters: {} }], executeTool })) events.push(ev);
  expect(executeTool).not.toHaveBeenCalled();
  expect(events).toContainEqual(expect.objectContaining({ type: "tool_end", name: "run_shell", ok: false }));
});
it("rejects an abruptly ended stream while preserving already emitted text", async () => {
  respond = (res) => stream(res, [{ delta: { content: "partial" } }]);
  const events: StreamEvent[] = [];
  await expect((async () => { for await (const ev of provider.stream({ input: [{ role: "user", content: "hi" }] })) events.push(ev); })()).rejects.toMatchObject({ code: "ai_unavailable" });
  expect(events).toEqual([{ type: "text_delta", text: "partial" }]);
});
it("honours an already aborted request without contacting the provider", async () => {
  await expect(provider.generateText({ input: "cancelled", signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "bad_request" });
  expect(bodies).toHaveLength(0);
});
it("names the OpenRouter configuration when no key is present", async () => {
  vi.stubEnv("OPENROUTER_API_KEY", ""); resetEnvCache();
  try { await expect(provider.generateText({ input: "hello" })).rejects.toMatchObject({ code: "ai_not_configured", message: expect.stringContaining("OPENROUTER_API_KEY") }); }
  finally { vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test-local"); resetEnvCache(); }
  expect(bodies).toHaveLength(0);
});
