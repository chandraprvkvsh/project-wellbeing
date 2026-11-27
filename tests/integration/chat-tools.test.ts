import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, query, queryOne, queryRows } from "@/server/db";
import { addMessage, createConversation } from "@/server/conversations";
import { executeTool, toolSpecs, TOOLS, type ToolContext } from "@/server/tools";
import { LabelLedger } from "@/server/orchestrator/evidence";
import { LOCAL_USER_ID } from "@/server/config";
import { makeDeps } from "../helpers/chat-fakes";

afterAll(() => closePool());

let ctx: ToolContext;
beforeAll(async () => {
  // identical live memories are de-duplicated (unique index), so start from a clean slate
  await query("DELETE FROM memories");
  const c = await createConversation();
  const m = await addMessage({ conversationId: c.id, role: "assistant", content: "", status: "streaming" });
  ctx = { conversationId: c.id, messageId: m.id, requestId: "t", userMessage: "Hello", deps: makeDeps().deps, ledger: new LabelLedger(), surfaced: [] };
});

const call = (name: string, args: unknown, raw?: string) => executeTool(ctx, { id: "c", name, rawArguments: raw ?? JSON.stringify(args) });
const parse = (r: { output: string }) => JSON.parse(r.output);

describe("tool registry", () => {
  it("exposes all required tools with strict JSON schemas", () => {
    const names = toolSpecs().map((t) => t.name).sort();
    expect(names).toEqual(["calculate", "date_time", "future_planning", "get_goal", "get_life_context", "get_recent_events", "retrieve_source", "save_memory", "search_conversations", "search_knowledge", "search_memories", "update_context"]);
    for (const t of toolSpecs()) {
      const p = t.parameters as { type: string; additionalProperties?: boolean; $schema?: string };
      expect(p.type).toBe("object");
      expect(p.additionalProperties).toBe(false);
      expect(p.$schema).toBeUndefined();
    }
    expect(TOOLS.length).toBe(13);
    // research_web is only offered when web research is allowed
    expect(toolSpecs(undefined, { web: true }).map((t) => t.name)).toContain("research_web");
    expect(names).not.toContain("research_web");
  });

  it("returns structured errors (never throws) for unknown tools, bad JSON and schema violations", async () => {
    expect(parse(await call("rm_rf", {}))).toMatchObject({ error: "unknown_tool" });
    expect(parse(await call("calculate", null, "{not json"))).toMatchObject({ error: "invalid_arguments" });
    const r = await call("calculate", { expression: 42 });
    expect(r.ok).toBe(false);
    expect(parse(r).issues[0].path).toBe("expression");
    expect(parse(await call("calculate", { expression: "1+1", shell: "ls" })).error).toBe("invalid_arguments"); // extra keys rejected
    expect(parse(await call("search_knowledge", { query: "x" })).error).toBe("invalid_arguments"); // too short
  });

  it("calculate works and rejects code-injection attempts", async () => {
    expect(parse(await call("calculate", { expression: "10000*(1+0.07)^10" })).result).toBeCloseTo(19671.51, 1);
    for (const expr of ["process.env.OPENAI_API_KEY", "require('child_process').execSync('ls')", "constructor.constructor('return process')()", "(()=>1)()"]) {
      const r = await call("calculate", { expression: expr });
      expect(r.ok, expr).toBe(false);
      expect(r.output).not.toContain("sk-");
    }
  });

  it("logs every call to tool_calls with status and latency", async () => {
    const rows = await queryRows<{ status: string; latency_ms: number; tool_name: string }>("SELECT status, latency_ms, tool_name FROM tool_calls WHERE message_id = $1", [ctx.messageId]);
    expect(rows.length).toBeGreaterThanOrEqual(6);
    expect(new Set(rows.map((r) => r.status))).toEqual(new Set(["ok", "error", "invalid_arguments"]));
    expect(rows.every((r) => typeof r.latency_ms === "number")).toBe(true);
  });

  it("search tools go through deps and continue citation labels", async () => {
    const k = parse(await call("search_knowledge", { query: "deep work" }));
    expect(k.results[0].label).toBe("K1");
    expect(k.results[0].content).toContain("Deep work");
    const m = parse(await call("search_memories", { query: "savings" }));
    expect(m.results[0].label).toBe("M1");
    const c = parse(await call("search_conversations", { query: "part-time" }));
    expect(c.results[0].label).toBe("C1");
    expect(ctx.surfaced.map((s) => s.label).sort()).toEqual(["C1", "K1", "M1"]);
    const again = parse(await call("search_knowledge", { query: "deep work again" }));
    expect(again.results[0].label).toBe("K1"); // same item ⇒ same label
  });

  it("save_memory creates a candidate unless the user explicitly asked to remember", async () => {
    const args = { content: "User prefers mornings for deep work.", kind: "PREFERENCE", permanence: "long_term", importance: 0.6, user_asked_to_remember: true };
    const r1 = parse(await call("save_memory", args)); // userMessage = "Hello" has no cue ⇒ stays a candidate even if the model claims otherwise
    expect(r1.status).toBe("candidate");
    const row = await queryOne<{ status: string; user_confirmed: boolean }>("SELECT status, user_confirmed FROM memories WHERE id = $1", [r1.memoryId]);
    expect(row).toMatchObject({ status: "candidate", user_confirmed: false });
    const r2 = parse(await executeTool({ ...ctx, userMessage: "Please remember that I prefer mornings." }, { id: "c", name: "save_memory", rawArguments: JSON.stringify(args) }));
    expect(r2.status).toBe("active");
    const r3 = parse(await executeTool({ ...ctx, userMessage: "Please remember this" }, { id: "c", name: "save_memory", rawArguments: JSON.stringify({ ...args, kind: "INFERENCE", content: "User seems impulsive." }) }));
    expect(r3.status).toBe("candidate"); // inferences are never auto-confirmed
    // audit trail: created (candidate) + confirmed (user explicitly asked to remember the same statement later)
    const events = await queryRows("SELECT event_type FROM memory_events WHERE memory_id = $1 ORDER BY created_at", [r1.memoryId]);
    expect(events.map((e) => e.event_type)).toEqual(["created", "confirmed"]);
  });

  it("update_context only creates a pending proposal and never edits documents", async () => {
    const before = await queryOne<{ n: string }>("SELECT count(*) AS n FROM life_context_documents");
    const r = parse(await call("update_context", { domain: "career", statement: "User left Acme in May.", kind: "FACT", reason: "User said so" }));
    expect(r.proposed).toBe(true);
    const cand = await queryOne<{ status: string; category: string }>("SELECT status, category FROM context_candidates WHERE id = $1", [r.candidateId]);
    expect(cand).toMatchObject({ status: "pending", category: "career" });
    expect((await queryOne<{ n: string }>("SELECT count(*) AS n FROM life_context_documents"))!.n).toBe(before!.n);
    expect(parse(await call("update_context", { domain: "../../etc/passwd", statement: "x", kind: "FACT", reason: "" })).error).toBe("invalid_arguments");
  });

  it("get_goal reads goals; get_life_context reads docs; get_recent_events works", async () => {
    await query("INSERT INTO goals (user_id, title, status) VALUES ($1, 'Launch MVP', 'active')", [LOCAL_USER_ID]);
    const g = parse(await call("get_goal", { status: "active" }));
    expect(g.goals.map((x: { title: string }) => x.title)).toContain("Launch MVP");
    const d = parse(await call("get_life_context", { domain: "career" }));
    expect(d.label).toMatch(/^P\d/);
    expect(parse(await call("get_life_context", { domain: "nonsense" })).error).toBe("invalid_arguments");
    expect(parse(await call("get_recent_events", { days: 7 })).events).toHaveLength(1);
  });

  it("date_time and future_planning do correct date maths", async () => {
    const dt = parse(await call("date_time", { timezone: "Asia/Tokyo" }));
    expect(dt.timezone).toBe("Asia/Tokyo");
    expect(dt.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(parse(await call("date_time", { timezone: "Not/AZone" })).timezone).toBeTruthy(); // falls back, no crash
    expect(parse(await call("future_planning", { action: "add", start_date: "2026-01-31", amount: 1, unit: "months" })).result).toBe("2026-02-28");
    expect(parse(await call("future_planning", { action: "add", start_date: "2026-01-01", amount: 2, unit: "weeks" })).result).toBe("2026-01-15");
    expect(parse(await call("future_planning", { action: "diff", start_date: "2026-01-01", end_date: "2026-03-01" }))).toMatchObject({ days: 59, months: 2 });
    const m = parse(await call("future_planning", { action: "milestones", start_date: "2026-01-01", end_date: "2026-01-11", milestones: 5 }));
    expect(m.milestones.map((x: { date: string }) => x.date)).toEqual(["2026-01-03", "2026-01-05", "2026-01-07", "2026-01-09", "2026-01-11"]);
    expect((await call("future_planning", { action: "diff", start_date: "2026-01-01" })).ok).toBe(false);
    expect((await call("future_planning", { action: "add", start_date: "garbage", amount: 1, unit: "days" })).ok).toBe(false);
  });

  it("retrieve_source validates ids and resolves memories", async () => {
    const r = parse(await call("save_memory", { content: "Retrievable memory text.", kind: "FACT", permanence: "long_term", importance: 0.5, user_asked_to_remember: false }));
    expect(parse(await call("retrieve_source", { type: "memory", id: r.memoryId })).content).toBe("Retrievable memory text.");
    expect((await call("retrieve_source", { type: "memory", id: "'; DROP TABLE memories;--" })).ok).toBe(false);
    expect(parse(await call("retrieve_source", { type: "knowledge_chunk", id: "11111111-1111-1111-1111-111111111111" })).found).toBe(false);
  });
});
