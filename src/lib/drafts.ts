import { sensitiveStorage } from "./private-storage";
/** Per-conversation composer drafts in localStorage (never lost on refresh / navigation). Storage is injectable for tests. */
export interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
  key?(i: number): string | null;
  readonly length?: number;
}
const PREFIX = "pw.draft.";
const MAX_CHARS = 200_000;
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;

export const draftKey = (conversationId?: string | null) => `${PREFIX}${conversationId || "new"}`;

function store(s?: KV): KV | null {
  if (s) return s;
  try {
    return typeof window === "undefined" ? null : sensitiveStorage();
  } catch {
    return null;
  }
}

export function loadDraft(conversationId?: string | null, s?: KV): string {
  try {
    const raw = store(s)?.getItem(draftKey(conversationId));
    if (!raw) return "";
    const d = JSON.parse(raw) as { text?: string; at?: number };
    return typeof d.text === "string" ? d.text : "";
  } catch {
    return "";
  }
}

export function saveDraft(conversationId: string | null | undefined, text: string, s?: KV, now = Date.now()): void {
  const st = store(s);
  if (!st) return;
  try {
    if (!text.trim()) st.removeItem(draftKey(conversationId));
    else st.setItem(draftKey(conversationId), JSON.stringify({ text: text.slice(0, MAX_CHARS), at: now }));
  } catch {
    /* quota / private mode: drafts are best-effort */
  }
}

export function clearDraft(conversationId?: string | null, s?: KV): void {
  try {
    store(s)?.removeItem(draftKey(conversationId));
  } catch {
    /* ignore */
  }
}

/** Remove drafts older than 30 days (called opportunistically). */
export function pruneDrafts(s?: KV, now = Date.now()): number {
  const st = store(s);
  if (!st || typeof st.key !== "function" || st.length === undefined) return 0;
  let removed = 0;
  try {
    for (let i = st.length - 1; i >= 0; i--) {
      const k = st.key(i);
      if (!k?.startsWith(PREFIX)) continue;
      try {
        const d = JSON.parse(st.getItem(k) ?? "{}") as { at?: number };
        if (!d.at || now - d.at > MAX_AGE_MS) {
          st.removeItem(k);
          removed++;
        }
      } catch {
        st.removeItem(k);
        removed++;
      }
    }
  } catch {
    /* ignore */
  }
  return removed;
}
