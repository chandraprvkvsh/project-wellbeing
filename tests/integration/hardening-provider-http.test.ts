/**
 * The OpenAI provider against a local fake Responses API (OPENAI_BASE_URL): real HTTP, real SDK, real retry logic.
 * Verifies status-code handling, retry rules, the concurrency cap and the stream stall / truncation / refusal paths.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetEnvCache } from "@/server/config";
import { OpenAIProvider, resetOpenAIClient } from "@/server/ai/openai-provider";
import { z } from "zod";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;
let server: http.Server;
let handler: Handler = (_req, res) => res.writeHead(500).end();
let requests = 0;
let inflight = 0;
let maxInflight = 0;
const provider = new OpenAIProvider();

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests++;
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      res.on("close", () => inflight--);
      handler(req, res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  process.env.OPENAI_API_KEY = "sk-test-fake";
  process.env.AI_MAX_CONCURRENCY = "3";
  process.env.AI_STREAM_IDLE_SECONDS = "1";
  resetEnvCache();
  resetOpenAIClient();
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  requests = 0;
  inflight = 0;
  maxInflight = 0;
});

const json = (res: http.ServerResponse, status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const okResponse = (text = "ok") => ({ id: "r", object: "response", status: "completed", model: "fake", output_text: text, output: [{ type: "message", content: [{ type: "output_text", text, annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1 } });
const sse = (res: http.ServerResponse) => res.writeHead(200, { "content-type": "text/event-stream" });
const ev = (res: http.ServerResponse, type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

describe("A. status codes → specific errors, with the right retry behaviour", () => {
  it("401 → ai_auth_failed after ONE request (never retried)", async () => {
    handler = (_q, res) => json(res, 401, { error: { message: "Incorrect API key provided: sk-test****fake", type: "invalid_request_error", code: "invalid_api_key" } });
    await expect(provider.generateText({ input: "hi", reasoningEffort: "low" })).rejects.toMatchObject({ code: "ai_auth_failed" });
    expect(requests).toBe(1);
  });

  it("429 insufficient_quota → ai_quota_exceeded after ONE request (waiting cannot fix an empty balance)", async () => {
    handler = (_q, res) => json(res, 429, { error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", code: "insufficient_quota" } });
    const t0 = Date.now();
    await expect(provider.generateText({ input: "hi", reasoningEffort: "low" })).rejects.toMatchObject({ code: "ai_quota_exceeded", message: expect.stringMatching(/credit|billing/i) });
    expect(requests).toBe(1);
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it("an ordinary 429 is retried with backoff and then succeeds", async () => {
    let n = 0;
    handler = (_q, res) => (++n < 3 ? json(res, 429, { error: { message: "Rate limit reached", type: "rate_limit_exceeded", code: "rate_limit_exceeded" } }) : json(res, 200, okResponse("recovered")));
    const r = await provider.generateText({ input: "hi", reasoningEffort: "low" });
    expect(r.text).toBe("recovered");
    expect(requests).toBe(3);
  }, 30_000);

  it("404 model_not_found → ai_model_unavailable naming the model; 5xx outage → generic ai_unavailable", async () => {
    handler = (_q, res) => json(res, 404, { error: { message: "The model `gpt-nope` does not exist or you do not have access to it.", type: "invalid_request_error", code: "model_not_found" } });
    await expect(provider.generateText({ model: "gpt-nope", input: "hi", reasoningEffort: "low" })).rejects.toMatchObject({ code: "ai_model_unavailable", message: expect.stringContaining("gpt-nope") });
    expect(requests).toBe(1);
    handler = (_q, res) => json(res, 503, { error: { message: "overloaded" } });
    await expect(provider.generateText({ input: "hi", reasoningEffort: "low" })).rejects.toMatchObject({ code: "ai_unavailable" });
    expect(requests).toBeGreaterThan(2); // 503s are retried before giving up
  }, 60_000);

  it("context_length_exceeded → ai_context_too_long (one request)", async () => {
    handler = (_q, res) => json(res, 400, { error: { message: "This model's maximum context length is 400000 tokens. However, your messages resulted in 500000 tokens.", type: "invalid_request_error", code: "context_length_exceeded" } });
    await expect(provider.generateText({ input: "hi", reasoningEffort: "low" })).rejects.toMatchObject({ code: "ai_context_too_long" });
    expect(requests).toBe(1);
  });

  it("malformed structured output is retried once, then reported (never thrown as a crash)", async () => {
    handler = (_q, res) => json(res, 200, okResponse("this is not json at all"));
    await expect(provider.generateJSON({ input: "x", schema: z.object({ a: z.string() }), schemaName: "t", reasoningEffort: "low" })).rejects.toMatchObject({ code: "internal", message: expect.stringMatching(/malformed/i) });
    expect(requests).toBe(2);
  });
});

describe("A. concurrency cap", () => {
  it("20 simultaneous utility calls never exceed AI_MAX_CONCURRENCY in flight", async () => {
    handler = (_q, res) => setTimeout(() => json(res, 200, okResponse("done")), 120);
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => provider.generateText({ input: `q${i}`, reasoningEffort: "low" })));
    expect(out).toHaveLength(20);
    expect(maxInflight).toBeLessThanOrEqual(3);
    expect(maxInflight).toBeGreaterThan(1); // …but they did run in parallel
  }, 30_000);
});

describe("A. streaming edge cases", () => {
  const collect = async (req: Parameters<OpenAIProvider["stream"]>[0]) => {
    const events: Array<{ type: string; [k: string]: unknown }> = [];
    let error: unknown;
    try {
      for await (const e of provider.stream(req)) events.push(e as never);
    } catch (e) {
      error = e;
    }
    return { events, error };
  };

  it("a stream that goes silent is cut by the idle watchdog; the partial text was already delivered", async () => {
    handler = (_q, res) => {
      sse(res);
      ev(res, "response.output_text.delta", { delta: "Half an ans" });
      // …and then nothing, forever
    };
    const t0 = Date.now();
    const { events, error } = await collect({ input: [{ role: "user", content: "hi" }], reasoningEffort: "low" });
    expect(events.filter((e) => e.type === "text_delta").map((e) => e.text).join("")).toBe("Half an ans");
    expect(error).toMatchObject({ code: "ai_unavailable" });
    expect(Date.now() - t0).toBeLessThan(8000);
  }, 30_000);

  it("response.incomplete(max_output_tokens) surfaces as completed.incomplete", async () => {
    handler = (_q, res) => {
      sse(res);
      ev(res, "response.output_text.delta", { delta: "The answer begins" });
      ev(res, "response.incomplete", { response: { model: "fake", output: [], usage: { input_tokens: 1, output_tokens: 1 }, incomplete_details: { reason: "max_output_tokens" } } });
      res.end();
    };
    const { events, error } = await collect({ input: [{ role: "user", content: "hi" }], reasoningEffort: "low" });
    expect(error).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "completed", text: "The answer begins", incomplete: "max_output_tokens" });
  });

  it("a refusal is delivered as text and flagged", async () => {
    handler = (_q, res) => {
      sse(res);
      ev(res, "response.refusal.delta", { delta: "I can't help with that." });
      ev(res, "response.completed", { response: { model: "fake", output: [], usage: { input_tokens: 1, output_tokens: 1 } } });
      res.end();
    };
    const { events } = await collect({ input: [{ role: "user", content: "hi" }], reasoningEffort: "low" });
    expect(events.filter((e) => e.type === "text_delta").map((e) => e.text).join("")).toBe("I can't help with that.");
    expect(events.at(-1)).toMatchObject({ type: "completed", refusal: true });
  });

  it("a connection dropped mid-stream ends with a friendly error, not a crash", async () => {
    handler = (_q, res) => {
      sse(res);
      ev(res, "response.output_text.delta", { delta: "Partial" });
      setTimeout(() => res.destroy(), 100);
    };
    const { events, error } = await collect({ input: [{ role: "user", content: "hi" }], reasoningEffort: "low" });
    expect(events.some((e) => e.type === "text_delta")).toBe(true);
    expect(error).toMatchObject({ code: expect.stringMatching(/^ai_/) });
  }, 30_000);
});
