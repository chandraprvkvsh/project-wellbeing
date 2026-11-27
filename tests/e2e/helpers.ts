import type { APIRequestContext } from "@playwright/test";
import type { ChatStreamEvent } from "../../src/shared/types";

/** POST /api/chat and collect every SSE event (the request resolves once the stream closes). */
export async function chat(request: APIRequestContext, body: Record<string, unknown>): Promise<ChatStreamEvent[]> {
  const res = await request.post("/api/chat", { data: body, timeout: 240_000 });
  if (!res.ok()) throw new Error(`chat failed ${res.status()}: ${await res.text()}`);
  return (await res.text())
    .split("\n\n")
    .map((f) => f.trim())
    .filter((f) => f.startsWith("data:"))
    .map((f) => JSON.parse(f.slice(5)) as ChatStreamEvent);
}

export const answerText = (events: ChatStreamEvent[]) => events.filter((e): e is Extract<ChatStreamEvent, { type: "delta" }> => e.type === "delta").map((e) => e.text).join("");

export async function pollUntil<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 120_000, everyMs = 2000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("pollUntil timed out");
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
