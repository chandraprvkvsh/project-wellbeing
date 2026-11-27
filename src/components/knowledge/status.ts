import type { KnowledgeSourceDTO } from "@/shared/types";

export type Tone = "neutral" | "accent" | "local" | "warn" | "danger";

export interface SourceStatus {
  key: "deleted" | "disabled" | "missing" | "needs_file" | "indexing" | "failed" | "update_pending" | "partial" | "stale" | "ready" | "not_indexed";
  label: string;
  tone: Tone;
  /** One plain sentence: what it means and what to do. */
  detail: string | null;
}

/** The single status chip a source card shows (most important state wins). Pure — unit-tested. */
export function sourceStatus(s: KnowledgeSourceDTO): SourceStatus {
  if (s.deletedAt) return { key: "deleted", label: "Deleted", tone: "neutral", detail: "Hidden everywhere. Undo to bring it back." };
  if (s.enabled === false) return { key: "disabled", label: "Disabled", tone: "neutral", detail: "Not used when answering. Nothing was deleted — turn it back on any time." };
  if (s.fileMissing) return { key: "missing", label: "File missing", tone: "warn", detail: "The file was removed from knowledge/sources. The index is kept; put the file back or remove this source." };
  const busy = s.ingestionStatus === "ingesting" || s.ingestionStatus === "queued" || (s.indexing && ["running", "queued"].includes(s.indexing.status));
  if (busy) {
    const pct = s.indexing ? Math.round(Math.max(0, Math.min(1, s.indexing.progress)) * 100) : 0;
    return { key: "indexing", label: pct > 0 ? `Indexing ${pct}%` : "Indexing…", tone: "accent", detail: s.indexing?.stage ? `Stage: ${s.indexing.stage}` : "Waiting in the queue." };
  }
  if (s.acquisitionStatus === "needs_upload" && s.ingestionStatus === "not_ingested") return { key: "needs_file", label: "Needs your file", tone: "warn", detail: s.notes || "Under copyright — upload your own legally obtained copy, or drop it into knowledge/sources." };
  if (s.ingestionStatus === "failed") return { key: "failed", label: "Failed", tone: "danger", detail: s.hint ?? s.lastError };
  if (s.ingestionStatus === "partial") {
    const pending = /previous version stays searchable/i.test(s.lastError ?? "");
    return pending
      ? { key: "update_pending", label: "Update pending", tone: "warn", detail: "The new version could not be embedded yet. The previous version still works; it retries automatically." }
      : { key: "partial", label: "Partly indexed", tone: "warn", detail: "Some passages have no embedding yet. It retries automatically — keyword search works meanwhile." };
  }
  if (s.ingestionStatus === "ingested" && (s.staleEmbeddings ?? 0) > 0) return { key: "stale", label: "Needs re-embedding", tone: "warn", detail: `${s.staleEmbeddings} passage(s) were embedded with a different model. Re-index to refresh them.` };
  if (s.ingestionStatus === "ingested") return { key: "ready", label: "Ready", tone: "local", detail: null };
  return { key: "not_indexed", label: "Not indexed", tone: "neutral", detail: null };
}

/** Which actions make sense for a source in its current state. */
export function sourceActions(s: KnowledgeSourceDTO): { canToggle: boolean; canReindex: boolean; canRetry: boolean; canReplace: boolean; canTest: boolean; canContextual: boolean; canRemove: boolean } {
  const st = sourceStatus(s);
  const hasIndex = s.chunkCount > 0;
  const busy = st.key === "indexing";
  return {
    canToggle: !s.deletedAt && (hasIndex || s.enabled === false),
    canReindex: !busy && !s.deletedAt && s.acquisitionStatus !== "needs_upload",
    canRetry: st.key === "failed" || st.key === "partial" || st.key === "update_pending",
    canReplace: !s.deletedAt && !busy,
    canTest: hasIndex && s.enabled !== false && !s.deletedAt,
    canContextual: hasIndex && !busy && !s.contextual && !s.deletedAt,
    canRemove: !s.deletedAt,
  };
}

const SUPPORTED = [".pdf", ".epub", ".txt", ".md", ".markdown", ".docx", ".html", ".htm"];
export const ACCEPT = SUPPORTED.join(",");

export function isSupportedName(name: string): boolean {
  const base = name.split("/").pop() ?? name;
  if (base.startsWith(".")) return false;
  const dot = base.lastIndexOf(".");
  return dot >= 0 && SUPPORTED.includes(base.slice(dot).toLowerCase());
}

/** "just now", "12 s ago", "3 min ago", "2 h ago" — for the watcher strip. */
export function agoShort(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 5) return "just now";
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export function fmtUsd(n: number | undefined): string {
  if (n === undefined) return "—";
  if (n === 0) return "$0";
  return n < 0.01 ? "<$0.01" : `$${n.toFixed(n < 1 ? 3 : 2)}`;
}

export function fmtTokens(n: number | undefined): string {
  if (!n) return "0";
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
}
