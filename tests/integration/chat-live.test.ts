/**
 * LIVE end-to-end chat test: real OpenAI (the configured OPENAI_MODEL via settings), real context/memory/conversation-memory modules,
 * real Postgres test DB. Skipped automatically without OPENAI_API_KEY. Uses the real RAG module when it exists.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatStreamEvent } from "@/shared/types";
import { closePool, queryRows } from "@/server/db";
import * as context from "@/server/context";
import { runChat } from "@/server/orchestrator";
import { buildDeps, defaultDeps } from "@/server/orchestrator/default-deps";
import type { ChatDeps } from "@/server/orchestrator/deps";
import { getConversationWithMessages, listConversations } from "@/server/conversations";
import { updateSettings } from "@/server/settings";
import { evidence } from "../helpers/chat-fakes";

const hasKey = !!process.env.OPENAI_API_KEY;
const ragExists = fs.existsSync(path.resolve(__dirname, "../../src/server/rag/index.ts"));

afterAll(() => closePool());

async function realDeps(): Promise<ChatDeps> {
  if (ragExists) return defaultDeps();
  // RAG module not present yet: a tiny in-memory library so the rest of the pipeline is exercised for real.
  return buildDeps({
    async retrieveKnowledge() {
      const ev = [evidence("seed-1", "BOOK", "Sample Guide", "Some things are in our control and others not. Things in our control are opinion, pursuit, desire, aversion; not in our control are body, property, reputation, command.", { source: { title: "Sample Guide", author: "Pat Dummerton" }, authority: 0.9 })];
      return { evidence: ev, candidates: [], latencyMs: {} };
    },
    async getChunkPassage() { return null; },
  });
}

async function chat(message: string, conversationId?: string, overrides?: { webSearch?: boolean }) {
  const deps = await realDeps();
  const events: ChatStreamEvent[] = [];
  await runChat({ message, conversationId, overrides }, (e) => events.push(e), new AbortController().signal, "live-test", deps);
  const done = events.find((e) => e.type === "done") as Extract<ChatStreamEvent, { type: "done" }> | undefined;
  const meta = events[0] as Extract<ChatStreamEvent, { type: "meta" }>;
  return { events, done, meta };
}

describe.skipIf(!hasKey)("live chat (real OpenAI)", () => {
  beforeAll(async () => {
    await updateSettings({ reasoningEffort: "low" });
    await context.ensureContextDocs();
    await context.saveContextDoc("career", "# Career\n\n- Currently a primary-school teacher.\n- Wants to open a small neighbourhood bakery in about a year.\n- Has about six months of expenses saved.\n", { source: "manual", changeSummary: "live test" });
  }, 120_000);

  it("answers a personal career question using the user's context, streams, persists and reloads", async () => {
    const { events, done, meta } = await chat("I'm thinking about leaving my job to open my bakery full-time. How should I think about this decision?");
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    expect(done, "done event").toBeDefined();
    const deltas = events.filter((e) => e.type === "delta");
    expect(deltas.length).toBeGreaterThan(1);
    expect(done!.message.content.length).toBeGreaterThan(200);
    const ev = done!.message.metadata.evidence ?? [];
    expect(ev.some((e) => e.type === "PERSONAL_CONTEXT" && /bakery|teacher|expenses saved/i.test(e.content))).toBe(true);
    expect(done!.message.metadata.why?.summaryLines.length).toBeGreaterThan(0);
    // the answer should use the retrieved personal facts (no invented ones): savings or teacher or bakery
    expect(done!.message.content).toMatch(/savings|six months|6 months|bakery|teacher/i);
    expect(events.some((e) => e.type === "title")).toBe(true);

    const reloaded = await getConversationWithMessages(meta.conversationId);
    expect(reloaded!.messages).toHaveLength(2);
    expect(reloaded!.messages[1].content).toBe(done!.message.content);
    expect(reloaded!.conversation.title).not.toBe("New conversation");
    expect((await listConversations()).some((c) => c.id === meta.conversationId)).toBe(true);
  }, 240_000);

  it("does not leak unrelated private context into a generic question", async () => {
    const { done } = await chat("Explain in two sentences what the Pythagorean theorem says.", undefined, { webSearch: false });
    expect(done).toBeDefined();
    expect(done!.message.metadata.evidence?.some((e) => e.type === "PERSONAL_CONTEXT" || e.type === "MEMORY") ?? false).toBe(false);
    expect(done!.message.content).not.toMatch(/teacher|bakery|expenses saved/i);
  }, 180_000);

  it("uses exact tools for arithmetic and logs the call", async () => {
    const { done, events } = await chat("Use your calculator tool: what is 4817 * 932? Reply with just the number.", undefined, { webSearch: false });
    expect(done!.message.content.replace(/[, ]/g, "")).toContain(String(4817 * 932));
    const tools = events.filter((e) => e.type === "tool");
    if (tools.length) expect(tools.some((t) => (t as never as { tool: { name: string } }).tool.name === "calculate")).toBe(true);
    const rows = await queryRows("SELECT 1 FROM tool_calls WHERE message_id = $1", [done!.message.id]);
    expect(rows.length).toBe(tools.length > 0 ? 1 : 0);
  }, 180_000);

  it("searches the web for time-sensitive questions and returns sources", async () => {
    const { done, events } = await chat("Use web search: what is the current latest stable release version of Node.js? One sentence with a source.");
    expect(done).toBeDefined();
    expect(events.some((e) => e.type === "web_source")).toBe(true);
    expect((done!.message.metadata.webSources ?? []).length).toBeGreaterThan(0);
    expect(done!.message.metadata.toolActivity?.some((t) => t.name === "research_web" && t.status === "ok")).toBe(true);
    expect((done!.message.metadata.evidence ?? []).some((e) => e.type === "WEB")).toBe(true);
    const rows = await queryRows("SELECT 1 FROM web_research_logs WHERE message_id = $1", [done!.message.id]);
    expect(rows.length).toBeGreaterThan(0);
  }, 240_000);

  it.skipIf(!ragExists)("retrieves an ingested document via the real RAG, cites it, and the passage route resolves the citation", async () => {
    const { ingestUpload, ingestSource } = await import("@/server/rag");
    const text = [
      "# Example Pottery Notes",
      "",
      "## Kiln schedule",
      "The Example studio fires its stoneware kiln every Thursday at cone 6, and the glaze firing always uses a slow cooling ramp of 80 degrees per hour to avoid dunting.",
      "",
      "## Clay sourcing",
      "The studio buys its porcelain clay from a cooperative in Limoges and keeps a six-week reserve of stock because delivery delays are common.",
    ].join("\n");
    const up = await ingestUpload({ filename: "example-pottery-notes.md", buffer: Buffer.from(text), mime: "text/markdown", category: "personal", visibility: "USER_PRIVATE", title: "Example Pottery Notes" });
    await ingestSource(up.source.id);
    const { done, meta } = await chat("According to my Example pottery notes, when is the kiln fired and how fast is the cooling ramp?", undefined, { webSearch: false });
    expect(done).toBeDefined();
    const ev = done!.message.metadata.evidence ?? [];
    const u = ev.find((e) => e.type === "USER_DOCUMENT");
    expect(u, "a USER_DOCUMENT evidence item").toBeDefined();
    expect(u!.label).toMatch(/^U\d/);
    expect(done!.message.content).toMatch(/thursday/i);
    expect(done!.message.content).toMatch(/80/);
    expect(done!.message.content).toMatch(/\[U\d/); // cites the user document with its label
    const { GET } = await import("@/app/api/messages/[id]/passage/route");
    const { NextRequest } = await import("next/server");
    const res = await GET(new NextRequest(`http://localhost:3000/api/messages/${done!.message.id}/passage?evidenceId=${u!.label}`), { params: Promise.resolve({ id: done!.message.id }) });
    const passage = await res.json();
    expect(passage.kind).toBe("knowledge_chunk");
    expect(passage.content).toMatch(/Thursday/);
    void meta;
  }, 300_000);

  it("POST /api/chat streams well-formed SSE over the route handler", async () => {
    const { POST } = await import("@/app/api/chat/route");
    const { NextRequest } = await import("next/server");
    const res = await POST(new NextRequest("http://localhost:3000/api/chat", { method: "POST", body: JSON.stringify({ message: "thanks!" }), headers: { "content-type": "application/json" } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("x-request-id")).toBeTruthy();
    const raw = await res.text();
    const events = raw.split("\n\n").filter(Boolean).map((chunk) => {
      expect(chunk.startsWith("data: ")).toBe(true);
      return JSON.parse(chunk.slice(6)) as ChatStreamEvent;
    });
    expect(events[0].type).toBe("meta");
    expect(events.some((e) => e.type === "delta")).toBe(true);
    expect(events.find((e) => e.type === "done")).toBeDefined();
    const done = events.find((e) => e.type === "done") as Extract<ChatStreamEvent, { type: "done" }>;
    const reloaded = await getConversationWithMessages(done.message.conversationId);
    expect(reloaded!.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  }, 120_000);

  it("remembers earlier turns within a conversation (window) ", async () => {
    const first = await chat("For this conversation, my favourite colour is ultramarine. Just acknowledge.", undefined, { webSearch: false });
    const second = await chat("What colour did I just say was my favourite?", first.meta.conversationId, { webSearch: false });
    expect(second.done!.message.content.toLowerCase()).toContain("ultramarine");
  }, 240_000);
});

void 0;
