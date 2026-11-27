import type { Page } from "@playwright/test";

/** Serialise typed chat events into an SSE body. */
export function sse(events: unknown[]): string {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
}
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A complete, valid mocked answer stream (no model call, no cost). */
export function mockAnswer(text: string, opts: { convId?: string } = {}): string {
  const conversationId = opts.convId ?? uuid(9001);
  return sse([
    { type: "meta", conversationId, userMessageId: uuid(9002), assistantMessageId: uuid(9003), requestId: "mock" },
    { type: "status", stage: "generating" },
    { type: "delta", text },
    { type: "done", message: { id: uuid(9003), conversationId, role: "assistant", content: text, status: "complete", createdAt: new Date().toISOString(), metadata: {} } },
  ]);
}

/** Don't auto-open the first-run guide (tests that aren't about onboarding). */
export async function skipSetupGuide(page: Page) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem("pw.setup.dismissed", "1");
      localStorage.setItem("pw.checklist.hidden", "1");
    } catch {
      /* ignore */
    }
  });
}
export const UUIDS = { uuid };
