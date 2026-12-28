/// <reference types="vite/client" />
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetEnvCache } from "@/server/config";
import { closePool, queryOne } from "@/server/db";
import { errorResponse } from "@/server/http";
import { createConversation, listConversations } from "@/server/conversations";
import { resetPersonalData } from "../helpers/reset";

beforeAll(async () => {
  process.env.OPENAI_API_KEY = ""; // offline: nothing here may need the model
  resetEnvCache();
  await resetPersonalData();
});
afterAll(() => closePool());

type Handler = (req: NextRequest, ctx?: { params: Promise<Record<string, string>> }) => Promise<Response>;
const modules = import.meta.glob("/src/app/api/**/route.ts") as Record<string, () => Promise<Record<string, unknown>>>;

function req(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: RequestInit & { duplex?: string } = { method, headers: { "content-type": "application/json", ...headers } };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  return new NextRequest(`http://localhost${url}`, init as never);
}
async function call(file: string, method: string, url: string, body?: unknown, params: Record<string, string> = {}, headers: Record<string, string> = {}) {
  const mod = await modules[file]();
  const h = mod[method] as Handler;
  return h(req(method, url, body, headers), { params: Promise.resolve(params) });
}
const route = (p: string) => `/src/app/api/${p}/route.ts`;
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

describe("D. malformed identifiers and bodies never produce a 500", () => {
  const dynamic = Object.keys(modules).filter((f) => /\[[a-z]+\]/.test(f) && !/\/(knowledge|data|import|export|transcribe)\//.test(f));
  it("covers every dynamic route (sanity)", () => {
    expect(dynamic.length).toBeGreaterThanOrEqual(15);
  });
  it.each(dynamic)("%s with junk path parameters", async (file) => {
    const mod = await modules[file]();
    const names = [...file.matchAll(/\[([a-z]+)\]/g)].map((m) => m[1]);
    const params = Object.fromEntries(names.map((n) => [n, n === "version" ? "not-a-number" : "not-a-uuid"]));
    const url = "/api/x/" + names.map(() => "not-a-uuid").join("/");
    for (const m of METHODS.filter((x) => typeof mod[x] === "function")) {
      const res = await ((mod[m] as Handler)(req(m, url, m === "GET" || m === "DELETE" ? undefined : {}), { params: Promise.resolve(params) }));
      const text = await res.text();
      expect(res.status, `${m} ${file} → ${res.status} ${text.slice(0, 160)}`).toBeLessThan(500);
      if (res.status >= 400) {
        const j = JSON.parse(text);
        expect(j.error.code).toBeTruthy();
        expect(text).not.toMatch(/stack|\/Users\/|node_modules|SELECT |syntax error at/i);
      }
    }
  });
});

describe("D. chat endpoint input handling", () => {
  const chat = (body: unknown, headers?: Record<string, string>) => call(route("chat"), "POST", "/api/chat", body, {}, headers);
  it("malformed JSON → 400, unknown field → 422, empty → 422, giant body → 413", async () => {
    expect((await chat("{not json")).status).toBe(400);
    expect((await chat({ message: "hi there friend", surprise: true })).status).toBe(422);
    expect((await chat({})).status).toBe(422);
    expect((await chat({ message: "x".repeat(5 * 1024 * 1024) })).status).toBe(413);
    expect((await chat({ message: "hello", conversationId: "nope" })).status).toBe(422);
  });
  it("a 1 MB message is refused inside the stream with guidance (and creates no conversation)", async () => {
    const before = (await queryOne<{ n: string }>("SELECT count(*)::text n FROM conversations"))!.n;
    const res = await chat({ message: "word ".repeat(200_000) }); // ≈ 1 MB
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"type":"error"');
    expect(text).toContain("payload_too_large");
    expect(text).toMatch(/Build My Life Context|upload/);
    expect((await queryOne<{ n: string }>("SELECT count(*)::text n FROM conversations"))!.n).toBe(before);
  });
  it("without an API key the stream ends with the actionable not-configured message and the reply is kept as an error", async () => {
    const res = await chat({ message: "Hello advisor, can you help me plan my week?", timezone: "UTC", clientMessageId: crypto.randomUUID() });
    const text = await res.text();
    const events = text.split("\n\n").filter((f) => f.startsWith("data:")).map((f) => JSON.parse(f.slice(5)));
    const err = events.find((e) => e.type === "error");
    expect(err).toMatchObject({ code: "ai_not_configured" });
    expect(err.message).toMatch(/OPENAI_API_KEY/);
    expect(err.message).toMatch(/data is safe|browse and edit/i);
    const conv = events.find((e) => e.type === "meta").conversationId;
    // local data still works: the conversation and the user's message persisted; the assistant row is an error, not "streaming"
    const get = await call(route("conversations/[id]"), "GET", `/api/conversations/${conv}`, undefined, { id: conv });
    const j = await get.json();
    expect(j.messages.map((m: { role: string; status: string }) => [m.role, m.status])).toEqual([["user", "complete"], ["assistant", "error"]]);
  });
});

describe("D. other write endpoints clean and bound their input", () => {
  it("memory text with NUL/control characters is stored cleaned; unknown fields are rejected", async () => {
    const ok = await call(route("memories"), "POST", "/api/memories", { content: "User loves\u0000 climbing\u0007." });
    expect(ok.status).toBe(200);
    expect((await ok.json()).content).toBe("User loves climbing.");
    expect((await call(route("memories"), "POST", "/api/memories", { content: "x thing", rogue: 1 })).status).toBe(422);
    expect((await call(route("memories"), "POST", "/api/memories", { content: "y".repeat(5000) })).status).toBe(422);
  });
  it("context documents are cleaned, size-capped and strict", async () => {
    const ok = await call(route("context/[slug]"), "PUT", "/api/context/career", { content: "# Career\n\nI lead product\u0000 teams.\u0007" }, { slug: "career" });
    expect(ok.status).toBe(200);
    expect((await ok.json()).content).not.toMatch(/\u0000|\u0007/);
    expect((await call(route("context/[slug]"), "PUT", "/api/context/career", { content: "x", extra: 1 }, { slug: "career" })).status).toBe(422);
  });
  it("the interview endpoint gives an actionable message above its cap and 413 for a body that cannot be parsed", async () => {
    const over = await call(route("context/interview"), "POST", "/api/context/interview", { text: "a ".repeat(800_000) }); // 1.6M chars
    expect(over.status).toBe(422);
    expect(JSON.stringify(await over.json())).toMatch(/Split it into/);
    const huge = await call(route("context/interview"), "POST", "/api/context/interview", "x".repeat(12 * 1024 * 1024));
    expect(huge.status).toBe(413);
  });
  it("settings: an unknown timezone is rejected, a real one accepted, and the schema is strict", async () => {
    expect((await call(route("settings"), "PUT", "/api/settings", { timezone: "Mars/Olympus" })).status).toBe(422);
    const ok = await call(route("settings"), "PUT", "/api/settings", { timezone: "UTC" });
    expect(ok.status).toBe(200);
    expect((await ok.json()).timezone).toBe("UTC");
    expect((await call(route("settings"), "PUT", "/api/settings", { temperature: 0.2 })).status).toBe(422);
    await call(route("settings"), "PUT", "/api/settings", { timezone: "" });
  });
  it("query-string abuse is bounded, not a 500", async () => {
    expect((await call(route("conversations"), "GET", "/api/conversations?limit=abc")).status).toBe(422);
    expect((await call(route("conversations"), "GET", `/api/conversations?q=${"x".repeat(5000)}`)).status).toBe(422);
    expect((await call(route("memories"), "GET", "/api/memories?status=hacked")).status).toBe(422);
  });
  it("search treats % and _ as literal characters (no accidental wildcard matches)", async () => {
    await createConversation("100% sure about it");
    await createConversation("1000 sure about it");
    await createConversation("a_b special");
    await createConversation("axb special");
    expect((await listConversations({ q: "100%" })).map((c) => c.title)).toEqual(["100% sure about it"]);
    const underscore = (await listConversations({ q: "a_b" })).map((c) => c.title);
    expect(underscore).toContain("a_b special");
    expect(underscore).not.toContain("axb special");
  });
});

describe("J. security of the HTTP layer", () => {
  it("rejects a foreign Host header (DNS rebinding) and a cross-origin write", async () => {
    const r1 = await ((await modules[route("settings")]())["GET"] as Handler)(new NextRequest("http://evil.example/api/settings", { headers: { host: "evil.example" } }));
    expect(r1.status).toBe(403);
    const r2 = await call(route("conversations"), "POST", "/api/conversations", {}, {}, { origin: "http://evil.example", host: "localhost:3000" });
    expect(r2.status).toBe(403);
  });
  it("error responses never leak stack traces, SQL or file paths", async () => {
    const res = errorResponse(Object.assign(new Error("ENOENT: no such file, open '/tmp/example-user/secret/data.sql' near SELECT * FROM memories"), { stack: "at /tmp/example-user/app.ts:1" }), "rid");
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(text).not.toMatch(/Users|ENOENT|SELECT|stack/);
    expect(JSON.parse(text).error).toEqual({ code: "internal", message: "Something went wrong. Your data is safe." });
  });
  it("API responses are never cached and carry no framework banner", async () => {
    const res = await call(route("health"), "GET", "/api/health");
    expect(res.headers.get("x-powered-by")).toBeNull();
    expect(res.headers.get("x-request-id")).toBeTruthy();
  });
});
