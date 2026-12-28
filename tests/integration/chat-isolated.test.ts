// `overrides.isolated`: no recall in either direction, no memory writes, crisis handling unchanged. Fakes only.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import * as chat from "@/app/api/chat/route";
import { retrieveConversations } from "@/server/conversation-memory";
import { getMessages } from "@/server/conversations";
import { closePool, query } from "@/server/db";
import { runChat } from "@/server/orchestrator";
import { CRISIS_POINTERS } from "@/server/orchestrator/local-research";
import { updateSettings } from "@/server/settings";
import type { ChatRequest } from "@/shared/api";
import { collect, makeDeps, type FakeOptions } from "../helpers/chat-fakes";
import { resetPersonalData } from "../helpers/reset";

const FORBIDDEN = ["search_conversations", "get_recent_events", "save_memory", "update_context"];

beforeEach(async () => {
  await resetPersonalData();
  await updateSettings({ personalContextEnabled: true, memoryEnabled: true, webSearchEnabled: false });
});
afterAll(async () => { await resetPersonalData(); await closePool(); });

async function ask(input: Partial<ChatRequest>, opts: FakeOptions = {}) {
  const { deps, state } = makeDeps({ candidates: 1, ...opts });
  const events = await collect((emit) => runChat({ message: "How do I plan a pottery weekend?", ...input }, emit, new AbortController().signal, "isolated-test", deps));
  const meta = events.find((e) => e.type === "meta");
  const tools = (state.lastStreamRequest?.tools ?? []).map((t) => t.name);
  return { events, state, tools, conversationId: meta?.type === "meta" ? meta.conversationId : "" };
}

describe("isolated questions", () => {
  it("recall no other conversation, get no history or memory-writing tools, and leave no summary or memory", async () => {
    const r = await ask({ overrides: { isolated: true } });
    expect(r.events.some((e) => e.type === "done")).toBe(true);
    expect(r.state.calls.convs ?? 0).toBe(0);
    expect(r.state.extractCalls).toBe(0);
    expect(r.state.calls.summaries ?? 0).toBe(0);
    expect(r.events.some((e) => e.type === "memory_candidates")).toBe(false);
    for (const t of FORBIDDEN) expect(r.tools).not.toContain(t);
    // saved memories stay readable, as documented
    expect(r.state.calls.memories).toBeGreaterThan(0);
  });

  it("refuse a memory write even if the model calls the tool anyway", async () => {
    let result: { ok: boolean } | undefined;
    await ask({ overrides: { isolated: true } }, {
      streamEvents: async function* (req) {
        result = await req.executeTool!({ id: "c1", name: "save_memory", rawArguments: "{}" } as never);
        yield { type: "text_delta", text: "Done." };
        yield { type: "completed", text: "Done.", usage: {}, model: "fake" };
      },
    });
    expect(result).toMatchObject({ ok: false, output: JSON.stringify({ error: "tool_disabled" }) });
    expect((await query("SELECT 1 FROM memories")).rowCount).toBe(0);
  });

  it("are not recalled by other conversations, while ordinary ones are", async () => {
    const isolated = await ask({ overrides: { isolated: true } });
    const plain = await ask({});
    const found = (await retrieveConversations({ query: "pottery weekend" })).map((e) => e.source.conversationId);
    expect(found).toContain(plain.conversationId);
    expect(found).not.toContain(isolated.conversationId);
    expect(plain.state.calls.convs).toBe(1);
    expect(plain.state.extractCalls).toBe(1);
    expect(plain.tools).toEqual(expect.arrayContaining(FORBIDDEN));
  });

  it("stay isolated when the conversation is continued without the option", async () => {
    const first = await ask({ overrides: { isolated: true } });
    const next = await ask({ conversationId: first.conversationId, message: "And the pottery budget?" });
    expect(next.state.calls.convs ?? 0).toBe(0);
    expect(next.state.extractCalls).toBe(0);
    expect(next.state.calls.summaries ?? 0).toBe(0);
    const users = (await getMessages(first.conversationId)).filter((m) => m.role === "user");
    expect(users.map((m) => m.metadata.isolated)).toEqual([true, true]);
  });

  it("still carry the crisis pointers", async () => {
    const r = await ask({ message: "I want to die", overrides: { isolated: true } }, { answer: ["I'm glad you told me."] });
    const done = r.events.find((e) => e.type === "done");
    expect(done?.type === "done" && done.message.content).toContain(CRISIS_POINTERS);
  });

  it("are refused by the route when they would continue or regenerate a conversation, or are not a boolean", async () => {
    const post = (body: unknown) => chat.POST(new NextRequest("http://localhost:3000/api/chat", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), { params: Promise.resolve({}) } as never);
    const conversationId = crypto.randomUUID();
    expect((await post({ message: "hi", conversationId, overrides: { isolated: true } })).status).toBe(422);
    expect((await post({ regenerate: true, conversationId, overrides: { isolated: true } })).status).toBe(422);
    expect((await post({ message: "hi", overrides: { isolated: "yes" } })).status).toBe(422);
    expect((await post({ message: "hi", overrides: { other: true } })).status).toBe(422);
    const ok = await post({ message: "hi", overrides: { isolated: true } });
    expect(ok.status).toBe(200);
    await ok.body?.cancel();
  });
});
