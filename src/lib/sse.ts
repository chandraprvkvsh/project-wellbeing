import type { ChatRequest, InterviewResponse } from "@/shared/api";
import type { ChatStreamEvent } from "@/shared/types";
import { ApiClientError, toClientError } from "@/lib/api";

/**
 * Incremental Server-Sent-Events parser. Feed arbitrary text chunks (frames may be split anywhere);
 * `onEvent` receives each complete `data:` frame parsed as JSON. Malformed frames are skipped.
 */
export function createSSEParser(onEvent: (data: unknown) => void) {
  let buffer = "";
  const dispatch = (frame: string) => {
    const dataLines: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    if (!dataLines.length) return;
    try {
      onEvent(JSON.parse(dataLines.join("\n")));
    } catch {
      /* ignore malformed frame */
    }
  };
  return {
    push(chunk: string) {
      buffer += chunk.replace(/\r\n/g, "\n");
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        dispatch(frame);
      }
    },
    flush() {
      if (buffer.trim()) dispatch(buffer);
      buffer = "";
    },
  };
}

/** POST /api/chat and deliver typed events until the server closes the stream (which happens AFTER `done`). */
export async function streamChat(req: ChatRequest, onEvent: (e: ChatStreamEvent) => void, signal?: AbortSignal): Promise<void> {
  let res: Response;
  try {
    res = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(req), signal });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new ApiClientError(0, "network", "Can't reach the local server. Your local conversations and data are safe.");
  }
  if (!res.ok || !res.body) throw await toClientError(res);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = createSSEParser((d) => onEvent(d as ChatStreamEvent));
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    parser.push(decoder.decode(value, { stream: true }));
  }
  parser.push(decoder.decode());
  parser.flush();
}

/** Extraction emits heartbeats so long stories do not look like an idle HTTP connection. */
export async function streamInterview(text: string, signal?: AbortSignal): Promise<InterviewResponse> {
  const res = await fetch('/api/context/interview', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify({ text }), signal });
  if (!res.ok || !res.body) throw await toClientError(res);
  let result: InterviewResponse | undefined, failure: string | undefined;
  const parser = createSSEParser(value => {
    const event = value as { type: string; result?: InterviewResponse; message?: string };
    if (event.type === 'done') result = event.result;
    if (event.type === 'error') failure = event.message ?? 'Story extraction failed. Please retry.';
  });
  const reader = res.body.getReader(), decoder = new TextDecoder();
  try {
    for (;;) { const { value, done } = await reader.read(); if (done) break; parser.push(decoder.decode(value, { stream: true })); }
    parser.push(decoder.decode()); parser.flush();
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  if (failure) throw new Error(failure);
  if (!result) throw new Error('The connection ended before extraction completed. Your submitted story remains in Original stories.');
  return result;
}
