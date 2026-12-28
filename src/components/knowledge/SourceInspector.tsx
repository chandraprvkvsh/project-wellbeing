"use client";
import { Search } from "lucide-react";
import { useEffect, useState } from "react";
import { fmtTokens, fmtUsd, sourceStatus } from "@/components/knowledge/status";
import { Badge, Button, Drawer, Notice, Progress, Spinner, inputCls } from "@/components/ui";
import { api, errorMessage, qs } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatDateTime, num, timeAgo } from "@/lib/format";
import type { GetKnowledgeSourceResponse } from "@/shared/api";
import type { KnowledgeSearchHit } from "@/shared/types";

type Detail = GetKnowledgeSourceResponse;

/** Everything about one source: details, stats, documents, outline, jobs — and a "test retrieval" box scoped to just this source. */
export function SourceInspector({ id, onClose, initialQuery }: { id: string | null; onClose: () => void; initialQuery?: string }) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<KnowledgeSearchHit[] | null>(null);
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    setD(null);
    setError(null);
    setHits(null);
    setTestError(null);
    setQ(initialQuery ?? "");
    if (!id) return;
    let off = false;
    const load = () => api.get<Detail>(`/api/knowledge/sources/${id}`).then((r) => !off && setD(r)).catch((e) => !off && setError(errorMessage(e)));
    load();
    const t = setInterval(() => (document.visibilityState === "visible" ? load() : undefined), 4000);
    return () => {
      off = true;
      clearInterval(t);
    };
  }, [id, initialQuery]);

  const test = async () => {
    if (!id || q.trim().length < 2) return;
    setTesting(true);
    setTestError(null);
    try {
      const r = await api.get<{ hits: KnowledgeSearchHit[]; latencyMs: number; degraded: string[] }>(`/api/knowledge/sources/${id}/search${qs({ q: q.trim(), limit: 6 })}`);
      setHits(r.hits);
    } catch (e) {
      setTestError(errorMessage(e));
    } finally {
      setTesting(false);
    }
  };

  const s = d?.source;
  const st = s ? sourceStatus(s) : null;
  const rows: Array<[string, React.ReactNode]> = s
    ? [
        ["Author", s.author ?? "—"], ["Year", s.publicationYear ?? "—"], ["Category", s.category], ["Type", s.sourceType], ["Visibility", s.visibility],
        ["License", s.license ?? "—"], ["Provenance", s.provenance ?? "—"], ["Trust level", `${Math.round(s.authority * 100)}%`],
        ["Status", st ? <Badge tone={st.tone}>{st.label}</Badge> : "—"], ["Version", s.version ?? "—"], ["Last indexed", s.lastIndexedAt ? formatDateTime(s.lastIndexedAt) : "never"],
        ["Source URL", s.sourceUrl && /^https?:\/\//i.test(s.sourceUrl) ? <a className="break-all text-accent underline" href={s.sourceUrl} target="_blank" rel="noopener noreferrer">{s.sourceUrl}</a> : "—"],
        ["Your file", s.localPath ?? "—"],
      ]
    : [];
  return (
    <Drawer open={!!id} onClose={onClose} title={s?.title ?? "Source"} width="sm:w-[540px]">
      <div className="space-y-5 p-4">
        {error && <Notice tone="danger">{error}</Notice>}
        {!d && !error && <Spinner />}
        {s && st && (
          <>
            {s.description && <p className="text-sm text-ink-soft">{s.description}</p>}
            {st.detail && st.key !== "ready" && <Notice tone={st.tone === "danger" ? "danger" : "info"}>{st.detail}</Notice>}
            <div className="grid grid-cols-3 gap-2 text-center">
              {([["Passages", s.chunkCount.toLocaleString()], ["Tokens", fmtTokens(s.tokenCount)], ["Embed cost", fmtUsd(s.embedCostUsd)]] as const).map(([k, v]) => (
                <div key={k} className="rounded-xl bg-surface-2 px-2 py-2"><div className="text-[11px] text-ink-faint">{k}</div><div className="font-display text-lg tabular-nums">{v}</div></div>
              ))}
            </div>
            <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1.5 text-sm">
              {rows.map(([k, v]) => (<div key={k} className="contents"><dt className="text-ink-faint">{k}</dt><dd className="min-w-0 break-words">{v}</dd></div>))}
            </dl>

            {s.chunkCount > 0 && s.enabled !== false && (
              <section aria-label="Test retrieval">
                <h4 className="mb-1.5 text-xs font-medium uppercase tracking-wide text-ink-faint">Test retrieval in this source</h4>
                <form onSubmit={(e) => { e.preventDefault(); test(); }} className="flex gap-2">
                  <div className="relative min-w-0 flex-1">
                    <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-ink-faint" aria-hidden />
                    <input aria-label="Question to test" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ask something this book should answer…" className={cn(inputCls, "pl-8")} />
                  </div>
                  <Button type="submit" loading={testing} disabled={q.trim().length < 2}>Search</Button>
                </form>
                {testError && <Notice tone="danger" className="mt-2">{testError}</Notice>}
                {hits && (
                  hits.length === 0 ? <p className="mt-2 text-sm text-ink-faint">Nothing relevant found in this source for that question.</p> : (
                    <ul className="mt-2 space-y-2">
                      {hits.map((h) => (
                        <li key={h.chunkId} className="rounded-xl border border-line p-2.5 text-sm">
                          <div className="text-xs text-ink-faint">{[h.chapter, h.section].filter(Boolean).join(" · ") || "—"} · score {num(h.score)}</div>
                          <p className="mt-0.5 line-clamp-4 text-ink-soft">{h.content}</p>
                        </li>
                      ))}
                    </ul>
                  )
                )}
              </section>
            )}

            <section>
              <h4 className="mb-1.5 text-xs font-medium uppercase tracking-wide text-ink-faint">Documents ({d.documents.length})</h4>
              {d.documents.length === 0 ? <p className="text-sm text-ink-faint">No parsed documents yet.</p> : (
                <ul className="space-y-1.5">{d.documents.map((x) => (<li key={x.id} className="rounded-lg border border-line px-3 py-2 text-sm"><div className="flex items-center justify-between gap-2"><span className="truncate">{x.title}{x.version && x.version > 1 ? ` (v${x.version})` : ""}</span><Badge tone={x.status === "failed" ? "danger" : x.status === "embedded" ? "local" : "neutral"}>{x.status}</Badge></div><div className="text-xs text-ink-faint">{x.chunkCount} chunks{x.charCount ? ` · ${x.charCount.toLocaleString()} chars` : ""}</div>{x.error && <div className="text-xs text-danger">{x.error}</div>}</li>))}</ul>
              )}
            </section>
            {d.outline.length > 0 && (
              <section>
                <h4 className="mb-1.5 text-xs font-medium uppercase tracking-wide text-ink-faint">Outline</h4>
                <ul className="max-h-56 overflow-y-auto text-sm">{d.outline.slice(0, 120).map((o, i) => (<li key={i} style={{ paddingLeft: Math.max(0, o.level - 1) * 12 }} className="truncate text-ink-soft">{o.title}</li>))}</ul>
              </section>
            )}
            <section>
              <h4 className="mb-1.5 text-xs font-medium uppercase tracking-wide text-ink-faint">Indexing history</h4>
              {d.jobs.length === 0 ? <p className="text-sm text-ink-faint">No jobs recorded.</p> : (
                <ul className="space-y-1.5">{d.jobs.map((j) => {
                  const ctx = (j.stats as { contextual?: { inputTokens: number; outputTokens: number; calls: number } } | undefined)?.contextual;
                  return (
                    <li key={j.id} className="rounded-lg border border-line px-3 py-2 text-sm">
                      <div className="flex items-center justify-between"><span>{j.kind} · {j.stage ?? "—"}</span><Badge tone={j.status === "failed" ? "danger" : j.status === "completed" ? "local" : "accent"}>{j.status}</Badge></div>
                      {(j.status === "running" || j.status === "queued") && <Progress value={j.progress} className="mt-1.5" />}
                      <div className="mt-1 text-xs text-ink-faint">attempt {j.attempts} · {timeAgo(j.updatedAt)}{ctx ? ` · context notes used ${fmtTokens(ctx.inputTokens)} in / ${fmtTokens(ctx.outputTokens)} out tokens` : ""}</div>
                      {j.error && <div className="text-xs text-danger">{j.error}</div>}
                    </li>
                  );
                })}</ul>
              )}
            </section>
          </>
        )}
      </div>
    </Drawer>
  );
}
