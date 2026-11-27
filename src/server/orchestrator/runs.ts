/**
 * Registry of in-flight chat runs (one per conversation). The app is a single process, so this is authoritative:
 *  - a second message while a reply is being written is refused (two tabs, double-click) instead of interleaving;
 *  - regenerate aborts the active run first;
 *  - deleting a conversation aborts its run so the stream stops cleanly (no orphan writes);
 *  - "streaming" rows that are NOT registered here are leftovers of a crash (see healStaleStreaming).
 */
export interface ChatRun {
  conversationId: string;
  assistantMessageId: string;
  abort: AbortController;
  startedAt: number;
  /** Resolves when the run (including its post-processing) has fully finished. */
  finished: Promise<void>;
  markFinished: () => void;
}

const g = globalThis as unknown as { __pwRuns?: Map<string, ChatRun> };
const runs = (g.__pwRuns ??= new Map<string, ChatRun>());

export function activeRun(conversationId: string): ChatRun | undefined {
  return runs.get(conversationId);
}

export function activeAssistantMessageIds(): string[] {
  return [...runs.values()].map((r) => r.assistantMessageId);
}

/** Registers a run; returns null when one is already active for the conversation. */
export function beginRun(conversationId: string, assistantMessageId: string): ChatRun | null {
  if (runs.has(conversationId)) return null;
  let markFinished!: () => void;
  const finished = new Promise<void>((r) => (markFinished = r));
  const run: ChatRun = { conversationId, assistantMessageId, abort: new AbortController(), startedAt: Date.now(), finished, markFinished };
  runs.set(conversationId, run);
  return run;
}

export function endRun(run: ChatRun): void {
  if (runs.get(run.conversationId) === run) runs.delete(run.conversationId);
  run.markFinished();
}

/** Aborts the active run of a conversation and waits (bounded) for it to wind down. Returns whether one was active. */
export async function abortRun(conversationId: string, waitMs = 8000): Promise<boolean> {
  const run = runs.get(conversationId);
  if (!run) return false;
  run.abort.abort(new Error("superseded"));
  await Promise.race([run.finished, new Promise((r) => setTimeout(r, waitMs))]);
  return true;
}

/** Test hook. */
export function _resetRuns(): void {
  runs.clear();
}
