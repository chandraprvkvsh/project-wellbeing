import { afterAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { closePool, query } from "@/server/db";
import { addMessage, getConversation } from "@/server/conversations";
import * as conversations from "@/app/api/conversations/route";
import * as conversationById from "@/app/api/conversations/[id]/route";
import * as feedback from "@/app/api/messages/[id]/feedback/route";
import * as debugRoute from "@/app/api/messages/[id]/debug/route";
import * as passage from "@/app/api/messages/[id]/passage/route";
import * as settings from "@/app/api/settings/route";
import * as health from "@/app/api/health/route";
import * as prompts from "@/app/api/prompts/route";
import * as promptByName from "@/app/api/prompts/[name]/route";
import * as chat from "@/app/api/chat/route";

afterAll(() => closePool());

const req = (url: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost:3000${url}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
const ctx = <P extends Record<string, string>>(p: P) => ({ params: Promise.resolve(p) });
const json = async (r: Response) => r.json();

describe("conversation routes", () => {
  it("creates, lists, renames (locks title), stars, archives, searches and deletes", async () => {
    const created = await json(await conversations.POST(req("/api/conversations", "POST", {})));
    expect(created.title).toBe("New conversation");
    const id = created.id as string;
    await addMessage({ conversationId: id, role: "user", content: "How do I build deep focus habits?" });

    let list = await json(await conversations.GET(req("/api/conversations")));
    expect(list.conversations.some((c: { id: string }) => c.id === id)).toBe(true);

    const patched = await json(await conversationById.PATCH(req(`/api/conversations/${id}`, "PATCH", { title: "Focus plan", starred: true }), ctx({ id })));
    expect(patched).toMatchObject({ title: "Focus plan", starred: true });

    list = await json(await conversations.GET(req("/api/conversations?starred=true")));
    expect(list.conversations.map((c: { id: string }) => c.id)).toContain(id);

    list = await json(await conversations.GET(req("/api/conversations?q=focus")));
    expect(list.conversations.map((c: { id: string }) => c.id)).toContain(id);
    list = await json(await conversations.GET(req("/api/conversations?q=zzzznonexistentzzzz")));
    expect(list.conversations).toHaveLength(0);

    const got = await json(await conversationById.GET(req(`/api/conversations/${id}`), ctx({ id })));
    expect(got.messages).toHaveLength(1);
    expect(got.conversation.messageCount).toBe(1);

    await conversationById.PATCH(req(`/api/conversations/${id}`, "PATCH", { archived: true }), ctx({ id }));
    list = await json(await conversations.GET(req("/api/conversations")));
    expect(list.conversations.map((c: { id: string }) => c.id)).not.toContain(id);
    list = await json(await conversations.GET(req("/api/conversations?archived=true")));
    expect(list.conversations.map((c: { id: string }) => c.id)).toContain(id);

    const del = await conversationById.DELETE(req(`/api/conversations/${id}`, "DELETE"), ctx({ id }));
    expect(del.status).toBe(204);
    expect(await getConversation(id)).toBeNull();
    expect((await conversationById.GET(req(`/api/conversations/${id}`), ctx({ id }))).status).toBe(404);
    expect((await conversationById.GET(req(`/api/conversations/not-a-uuid`), ctx({ id: "not-a-uuid" }))).status).toBe(404);
  });

  it("validates PATCH bodies and blocks cross-origin writes", async () => {
    const created = await json(await conversations.POST(req("/api/conversations", "POST", { title: "t" })));
    const bad = await conversationById.PATCH(req(`/api/conversations/${created.id}`, "PATCH", { title: "", bogus: 1 }), ctx({ id: created.id }));
    expect(bad.status).toBe(422);
    const cross = await conversations.POST(req("/api/conversations", "POST", {}, { origin: "http://evil.example", host: "localhost:3000" }));
    expect(cross.status).toBe(403);
    const same = await conversations.POST(req("/api/conversations", "POST", {}, { origin: "http://localhost:3000", host: "localhost:3000" }));
    expect(same.status).toBe(200);
  });
});

describe("message routes", () => {
  it("stores feedback (upsert/delete), serves passages and debug data", async () => {
    const c = await json(await conversations.POST(req("/api/conversations", "POST", {})));
    const m = await addMessage({
      conversationId: c.id, role: "assistant", content: "answer",
      metadata: {
        evidence: [
          { id: "ctx:career", label: "P1", type: "PERSONAL_CONTEXT", source: { title: "Career" }, content: "You want to start a company.", relevance: 0.9, authority: 0.6, recency: 0.5, personalRelevance: 1, confidence: 0.8 },
          { id: "https://example.org/x", label: "W1", type: "WEB", source: { title: "Example", url: "https://example.org/x" }, content: "Snippet", relevance: 0.6, authority: 0.5, recency: 0.8, personalRelevance: 0, confidence: 0.5 },
        ],
      },
    });
    expect((await feedback.POST(req(`/api/messages/${m.id}/feedback`, "POST", { rating: "up" }), ctx({ id: m.id }))).status).toBe(204);
    expect((await feedback.POST(req(`/api/messages/${m.id}/feedback`, "POST", { rating: "down", comment: "too long" }), ctx({ id: m.id }))).status).toBe(204);
    const got = await json(await conversationById.GET(req(`/api/conversations/${c.id}`), ctx({ id: c.id })));
    expect(got.messages[0].feedback).toBe("down");
    expect((await feedback.DELETE(req(`/api/messages/${m.id}/feedback`, "DELETE"), ctx({ id: m.id }))).status).toBe(204);
    expect((await feedback.POST(req(`/api/messages/${m.id}/feedback`, "POST", { rating: "meh" }), ctx({ id: m.id }))).status).toBe(422);
    expect((await feedback.POST(req(`/api/messages/00000000-0000-0000-0000-000000000000/feedback`, "POST", { rating: "up" }), ctx({ id: "00000000-0000-0000-0000-000000000000" }))).status).toBe(404);

    const p1 = await json(await passage.GET(req(`/api/messages/${m.id}/passage?evidenceId=P1`), ctx({ id: m.id })));
    expect(p1).toMatchObject({ kind: "context", title: "Career" });
    const p2 = await json(await passage.GET(req(`/api/messages/${m.id}/passage?evidenceId=${encodeURIComponent("https://example.org/x")}`), ctx({ id: m.id })));
    expect(p2).toMatchObject({ kind: "web", url: "https://example.org/x" });
    expect((await passage.GET(req(`/api/messages/${m.id}/passage?evidenceId=K9`), ctx({ id: m.id }))).status).toBe(404);

    expect((await debugRoute.GET(req(`/api/messages/${m.id}/debug`), ctx({ id: m.id }))).status).toBe(404);
    await query(`INSERT INTO retrieval_logs (conversation_id, message_id, query, analysis, candidates, selected, composition, latency_ms) VALUES ($1,$2,'q',$3::jsonb,'[]'::jsonb,'["a"]'::jsonb,$4::jsonb,'{"total":5}'::jsonb)`,
      [c.id, m.id, JSON.stringify({ intent: "advice", domains: ["career"], subqueries: [], route: { domains: ["career"], confidence: 0.9, reason: "r" } }), JSON.stringify({ knowledge: 1, toolsCalled: [{ name: "calculate", status: "ok" }], webSearches: [] })]);
    const dbg = await json(await debugRoute.GET(req(`/api/messages/${m.id}/debug`), ctx({ id: m.id })));
    expect(dbg.route.domains).toEqual(["career"]);
    expect(dbg.toolsCalled[0].name).toBe("calculate");
    expect(dbg.composition).toEqual({ knowledge: 1 });
  });
});

describe("settings / health / prompts routes", () => {
  it("GET/PUT settings with validation; no temperature setting exists", async () => {
    const s = await json(await settings.GET(req("/api/settings")));
    expect(s.model).toBe(process.env.OPENAI_MODEL ?? "example-model");
    expect(s).not.toHaveProperty("temperature");
    const u = await json(await settings.PUT(req("/api/settings", "PUT", { reasoningEffort: "high", showSources: false })));
    expect(u).toMatchObject({ reasoningEffort: "high", showSources: false, model: process.env.OPENAI_MODEL ?? "example-model" });
    expect((await settings.PUT(req("/api/settings", "PUT", { reasoningEffort: "ludicrous" }))).status).toBe(422);
    expect((await settings.PUT(req("/api/settings", "PUT", { temperature: 0.2 }))).status).toBe(422);
    await settings.PUT(req("/api/settings", "PUT", { reasoningEffort: "medium", showSources: true }));
  });

  it("health reports db, pgvector, migrations and never leaks the key", async () => {
    const r = await health.GET(req("/api/health"));
    const body = await json(r);
    expect(r.status).toBe(200);
    expect(body).toMatchObject({ status: "ok", db: true, pgvector: true, });
    // the model names are configuration detail, not health: never exposed, even on loopback
    expect(body).not.toHaveProperty("model");
    expect(body).not.toHaveProperty("embeddingModel");
    expect(body.migrations).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(body)).not.toMatch(/sk-/);
  });

  it("lists, overrides and resets prompts", async () => {
    const list = await json(await prompts.GET(req("/api/prompts")));
    const names = list.prompts.map((p: { name: string }) => p.name);
    expect(names).toEqual(expect.arrayContaining(["system", "advisor", "safety", "rag", "memory", "web-research", "context-retrieval", "query-analysis"]));
    const put = await json(await promptByName.PUT(req("/api/prompts/advisor", "PUT", { content: "Custom advisor" }), ctx({ name: "advisor" })));
    expect(put).toMatchObject({ isOverridden: true, content: "Custom advisor" });
    expect(put.defaultContent).toContain("How you advise");
    const reset = await json(await promptByName.DELETE(req("/api/prompts/advisor", "DELETE"), ctx({ name: "advisor" })));
    expect(reset.isOverridden).toBe(false);
    expect((await promptByName.PUT(req("/api/prompts/../../etc/passwd", "PUT", { content: "x" }), ctx({ name: "../../etc/passwd" }))).status).toBe(404);
    expect((await promptByName.PUT(req("/api/prompts/nope", "PUT", { content: "x" }), ctx({ name: "nope" }))).status).toBe(404);
  });
});

describe("chat route validation", () => {
  it("rejects empty messages and malformed ids before streaming", async () => {
    expect((await chat.POST(req("/api/chat", "POST", { message: "  " }))).status).toBe(422);
    expect((await chat.POST(req("/api/chat", "POST", { conversationId: "nope", message: "hi" }))).status).toBe(422);
    expect((await chat.POST(req("/api/chat", "POST", {}))).status).toBe(422);
  });
});
