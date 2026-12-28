"use client";
import { Library, RefreshCw, Search, Wrench } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { AddKnowledge } from "@/components/knowledge/AddKnowledge";
import { KnowledgeSearch } from "@/components/knowledge/KnowledgeSearch";
import { ReadingListPanel } from "@/components/knowledge/ReadingListPanel";
import { SourceCard, type SourceHandlers } from "@/components/knowledge/SourceCard";
import { ContextualModal, EditSourceModal } from "@/components/knowledge/SourceDialogs";
import { SourceInspector } from "@/components/knowledge/SourceInspector";
import { ACCEPT } from "@/components/knowledge/status";
import { WatcherStrip } from "@/components/knowledge/WatcherStrip";
import { Button, Card, EmptyState, Menu, Notice, Spinner, inputCls } from "@/components/ui";
import { api, errorMessage, qs } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { ListKnowledgeSourcesResponse } from "@/shared/api";
import type { KnowledgeSourceDTO } from "@/shared/types";

const STATUS_FILTERS: Array<[string, string]> = [
  ["", "Any status"], ["ready", "Ready"], ["indexing", "Indexing"], ["failed", "Failed"], ["partial", "Partly indexed"], ["not_indexed", "Not indexed"], ["disabled", "Disabled"], ["missing", "File missing"], ["stale", "Needs re-embedding"],
];

export function KnowledgeView() {
  const { toast } = useApp();
  const params = useSearchParams();
  const [data, setData] = useState<ListKnowledgeSourcesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("");
  const [visibility, setVisibility] = useState("");
  const [status, setStatus] = useState("");
  const [tier, setTier] = useState("");
  const [view, setView] = useState<"active" | "all">("active");
  const [limit, setLimit] = useState(60);
  const [inspect, setInspect] = useState<string | null>(params.get("source"));
  const [editing, setEditing] = useState<KnowledgeSourceDTO | null>(null);
  const [contextual, setContextual] = useState<KnowledgeSourceDTO | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const targetRef = useRef<{ source: KnowledgeSourceDTO; mode: "replace" | "attach" } | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api.get<ListKnowledgeSourcesResponse>(`/api/knowledge/sources${qs({ q: q.trim(), category, visibility, status, tier })}`));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [q, category, visibility, status, tier]);

  useEffect(() => {
    const t = setTimeout(load, q ? 250 : 0);
    return () => clearTimeout(t);
  }, [load, q]);

  const working = data?.sources.some((s) => s.ingestionStatus === "queued" || s.ingestionStatus === "ingesting" || s.indexing);
  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => document.visibilityState === "visible" && load(), 2500);
    return () => clearInterval(t);
  }, [working, load]);

  const categories = useMemo(() => [...new Set(data?.sources.map((s) => s.category) ?? [])].sort(), [data]);
  // "active" = anything indexed / in progress / yours / switched off; the full catalogue of not-yet-acquired titles is under "all" and in the reading list above.
  const visible = useMemo(
    () =>
      (data?.sources ?? []).filter(
        (s) => view === "all" || status !== "" || s.ingestionStatus !== "not_ingested" || s.visibility === "USER_PRIVATE" || s.enabled === false || (s.acquisitionStatus !== "needs_upload" && s.acquisitionStatus !== "pending"),
      ),
    [data, view, status],
  );
  const shown = visible.slice(0, limit);

  const run = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    try {
      await fn();
      if (ok) toast(ok, "success");
      await load();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(null);
    }
  };

  const handlers: SourceHandlers = {
    inspect: (s) => setInspect(s.id),
    toggle: (s, enabled) => run(`t-${s.id}`, () => api.patch(`/api/knowledge/sources/${s.id}`, { enabled }), enabled ? `“${s.title}” is back in use.` : `“${s.title}” is switched off — nothing was deleted.`),
    edit: (s) => setEditing(s),
    replace: (s) => { targetRef.current = { source: s, mode: "replace" }; fileRef.current?.click(); },
    upload: (s) => { targetRef.current = { source: s, mode: "attach" }; fileRef.current?.click(); },
    reindex: (s) => run(`r-${s.id}`, () => api.post(`/api/knowledge/sources/${s.id}/reindex`), "Indexing started."),
    test: (s) => setInspect(s.id),
    contextual: (s) => setContextual(s),
    notDuplicate: (s) => run(`d-${s.id}`, () => api.patch(`/api/knowledge/sources/${s.id}`, { notDuplicate: true }), "Marked as a different book."),
    remove: async (s) => {
      try {
        await api.del(`/api/knowledge/sources/${s.id}`);
        await load();
        toast(`“${s.title}” was deleted.`, "info", {
          duration: 30_000,
          action: { label: "Undo", onClick: () => api.post(`/api/knowledge/sources/${s.id}/restore`).then(load).then(() => toast("Restored.", "success")).catch((e) => toast(errorMessage(e), "error")) },
        });
      } catch (e) {
        toast(errorMessage(e), "error");
      }
    },
  };

  const onFilePicked = async (file: File | undefined) => {
    const t = targetRef.current;
    if (!file || !t) return;
    const form = new FormData();
    form.set("file", file);
    try {
      if (t.mode === "replace") {
        await api.upload(`/api/knowledge/sources/${t.source.id}/replace`, form);
        toast("New version is being indexed. The current one stays searchable until it is ready.", "success", { duration: 6000 });
      } else {
        form.set("sourceId", t.source.id);
        form.set("visibility", t.source.visibility);
        form.set("title", t.source.title);
        if (t.source.author) form.set("author", t.source.author);
        await api.upload("/api/knowledge/upload", form);
        toast("Uploaded — indexing now.", "success");
      }
      await load();
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  };

  const toggleSel = (id: string, on: boolean) => setSelected((s) => { const n = new Set(s); if (on) n.add(id); else n.delete(id); return n; });
  const allSelected = shown.length > 0 && shown.every((s) => selected.has(s.id));
  const bulk = async (action: "enable" | "disable" | "reindex" | "delete") => {
    const ids = [...selected];
    if (!ids.length) return;
    setBusy(`b-${action}`);
    try {
      const r = await api.post<{ affected: number }>("/api/knowledge/sources/bulk", { ids, action });
      setSelected(new Set());
      await load();
      if (action === "delete") {
        toast(`${r.affected} source${r.affected === 1 ? "" : "s"} deleted.`, "info", {
          duration: 30_000,
          action: { label: "Undo", onClick: () => api.post("/api/knowledge/sources/bulk", { ids, action: "restore" }).then(load).then(() => toast("Restored.", "success")).catch((e) => toast(errorMessage(e), "error")) },
        });
      } else toast(`${r.affected} source${r.affected === 1 ? "" : "s"} updated.`, "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(null);
    }
  };

  const totals = data?.totals;
  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="font-display text-3xl">Knowledge</h2>
          <p className="mt-1 max-w-xl text-sm text-ink-soft">The library your advisor can cite. It starts empty: add your own books, papers and notes whenever you like and they are available to the next question.</p>
        </div>
        <Menu
          trigger={<Button><Wrench className="size-4" /> Maintenance</Button>}
          items={[
            { label: "Refresh the source list", icon: <RefreshCw className="size-3.5" />, onClick: () => run("sync", () => api.post("/api/knowledge/manifest/sync"), "Source list refreshed.") },
            { label: "Index every available title", icon: <Library className="size-3.5" />, onClick: () => run("all", () => api.post("/api/knowledge/ingest-all"), "Indexing queued for all available titles.") },
            "sep",
            { label: "Rebuild the search index (after deleting many books)", icon: <Wrench className="size-3.5" />, onClick: () => run("vec", () => api.post("/api/knowledge/vectors/reindex"), "Search index rebuilt.") },
          ]}
        />
      </div>

      {totals && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" aria-label="Library totals">
          {([["Sources in use", totals.sources], ["Documents", totals.documents], ["Passages", totals.chunks], ["Embedded", totals.embeddedChunks]] as const).map(([l, v]) => (
            <Card key={l} className="px-4 py-3"><div className="text-xs text-ink-faint">{l}</div><div className="font-display text-2xl tabular-nums">{v.toLocaleString()}</div></Card>
          ))}
        </div>
      )}
      {totals && (totals.disabledSources ?? 0) > 0 && <p className="-mt-2 text-xs text-ink-faint">{totals.disabledSources} source{totals.disabledSources === 1 ? " is" : "s are"} switched off and not counted.</p>}

      <WatcherStrip onActivity={load} />
      <AddKnowledge onAdded={load} />
      <ReadingListPanel onChange={load} />
      <KnowledgeSearch />

      <section aria-label="Your sources" className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-52 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-ink-faint" aria-hidden />
            <input aria-label="Filter sources" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter sources by title or author" className={cn(inputCls, "pl-8")} />
          </div>
          <select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} className={cn(inputCls, "w-auto")}>{STATUS_FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          <select aria-label="Category" value={category} onChange={(e) => setCategory(e.target.value)} className={cn(inputCls, "w-auto")}>
            <option value="">All categories</option>
            {categories.map((c) => <option key={c}>{c}</option>)}
          </select>
          <select aria-label="Reading-list tier" value={tier} onChange={(e) => setTier(e.target.value)} className={cn(inputCls, "w-auto")}>
            <option value="">Any tier</option><option value="1">Tier 1 · core</option><option value="2">Tier 2 · extended</option><option value="3">Tier 3 · deep</option>
          </select>
          <select aria-label="Source view" value={view} onChange={(e) => { setView(e.target.value as "active" | "all"); setLimit(60); }} className={cn(inputCls, "w-auto")}>
            <option value="active">Indexed &amp; yours</option>
            <option value="all">Whole catalogue</option>
          </select>
          <select aria-label="Visibility filter" value={visibility} onChange={(e) => setVisibility(e.target.value)} className={cn(inputCls, "w-auto")}>
            <option value="">Public + private</option><option value="PUBLIC">Public</option><option value="USER_PRIVATE">Private</option>
          </select>
        </div>

        {selected.size > 0 && (
          <div role="toolbar" aria-label="Bulk actions" className="sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-xl border border-accent/40 bg-accent-soft px-3 py-2 text-sm">
            <span className="font-medium">{selected.size} selected</span>
            <Button size="sm" onClick={() => bulk("enable")} loading={busy === "b-enable"}>Switch on</Button>
            <Button size="sm" onClick={() => bulk("disable")} loading={busy === "b-disable"}>Switch off</Button>
            <Button size="sm" onClick={() => bulk("reindex")} loading={busy === "b-reindex"}>Re-index</Button>
            <Button size="sm" variant="danger" onClick={() => bulk("delete")} loading={busy === "b-delete"}>Delete</Button>
            <button type="button" className="ml-auto text-xs underline underline-offset-2" onClick={() => setSelected(new Set())}>Clear selection</button>
          </div>
        )}
        {shown.length > 0 && (
          <label className="flex items-center gap-2 px-1 text-xs text-ink-faint">
            <input type="checkbox" checked={allSelected} onChange={(e) => setSelected(e.target.checked ? new Set(shown.map((s) => s.id)) : new Set())} className="size-3.5 accent-[var(--color-accent)]" />
            Select all {shown.length} shown
          </label>
        )}

        {error && <Notice tone="danger">{error}</Notice>}
        {!data && !error && <div className="flex justify-center py-10"><Spinner /></div>}
        {data && visible.length === 0 && (
          <EmptyState title={q || status || category || tier ? "No sources match those filters" : "Your library is empty — and that is fine"}>
            {q || status || category || tier ? "Try clearing a filter." : "Drop a book or a few notes above to start your library. The advisor works fine with no documents at all."}
          </EmptyState>
        )}
        <ul className="space-y-3">
          {shown.map((s) => (
            <li key={s.id}><SourceCard s={s} selected={selected.has(s.id)} onSelect={(c) => toggleSel(s.id, c)} busy={busy === `t-${s.id}` || busy === `r-${s.id}`} h={handlers} /></li>
          ))}
        </ul>
        {visible.length > limit && <div className="text-center"><Button onClick={() => setLimit((n) => n + 60)}>Show more ({visible.length - limit} left)</Button></div>}
      </section>

      <input ref={fileRef} type="file" accept={ACCEPT} className="hidden" onChange={(e) => { onFilePicked(e.target.files?.[0]); e.target.value = ""; }} />
      <SourceInspector id={inspect} onClose={() => setInspect(null)} />
      <EditSourceModal source={editing} categories={categories} onClose={() => setEditing(null)} onSaved={load} />
      <ContextualModal source={contextual} onClose={() => setContextual(null)} onStarted={load} />
    </div>
  );
}
