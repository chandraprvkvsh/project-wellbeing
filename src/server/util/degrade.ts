import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Lets deep modules (memory/context retrieval, …) report "I fell back to a weaker mode" (e.g. embeddings unavailable ⇒
 * lexical-only) without changing their return types. The chat pipeline wraps retrieval in `collectDegradation` and
 * surfaces the notes to the UI (metadata.degraded + warning events).
 */
const als = new AsyncLocalStorage<Set<string>>();

export function noteDegraded(name: string): void {
  als.getStore()?.add(name);
}

export async function collectDegradation<T>(fn: () => Promise<T>): Promise<{ value: T; degraded: string[] }> {
  const set = new Set<string>();
  const value = await als.run(set, fn);
  return { value, degraded: [...set] };
}
