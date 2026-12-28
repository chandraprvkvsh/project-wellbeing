"use client";
import { sensitiveStorage } from "@/lib/private-storage";
import { AlertTriangle, Brain, Check, History, Pencil, Plus, RefreshCw, Replace, Search, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { Badge, Button, Card, EmptyState, FieldLabel, Modal, Notice, Spinner, SkeletonList, inputCls } from "@/components/ui";
import { api, errorMessage, qs } from "@/lib/api";
import { cn } from "@/lib/cn";
import { findConflicts, type Conflict } from "@/lib/conflicts";
import { formatDateTime, pct, timeAgo } from "@/lib/format";
import type { ListMemoriesResponse } from "@/shared/api";
import { STATEMENT_KINDS, type MemoryDTO, type MemoryStatus, type MemoryType, type Permanence, type StatementKind } from "@/shared/types";

type Tab = "active" | "candidate" | "disabled" | "superseded";
const TABS: Array<[Tab, string]> = [["active", "Active"], ["candidate", "Needs review"], ["disabled", "Disabled"], ["superseded", "Superseded"]];

interface MemEvent { id: string; eventType: string; before: unknown; after: unknown; reason: string | null; createdAt: string }

export function MemoriesView() {
  const { toast, undoable, refreshStatus } = useApp();
  const sp = useSearchParams();
  const focus = sp.get("focus");
  const [tab, setTab] = useState<Tab>(() => {
    const t = sp.get("tab");
    return t && (["active", "candidate", "disabled", "superseded"] as string[]).includes(t) ? (t as Tab) : "active";
  });
  const [activeAll, setActiveAll] = useState<MemoryDTO[]>([]);
  const [dismissed, setDismissed] = useState<string[]>([]);
  useEffect(() => {
    try {
      setDismissed(JSON.parse(sensitiveStorage().getItem("pw.conflicts.dismissed") ?? "[]"));
    } catch {
      /* ignore */
    }
  }, []);
  const [q, setQ] = useState("");
  const [items, setItems] = useState<MemoryDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [candidateCount, setCandidateCount] = useState(0);
  const [adding, setAdding] = useState(false);
  const [superseding, setSuperseding] = useState<MemoryDTO | null>(null);
  const [history, setHistory] = useState<MemoryDTO | null>(null);
  const [deleting, setDeleting] = useState<MemoryDTO | null>(null);
  const [reindexing, setReindexing] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api.get<ListMemoriesResponse>(`/api/memories${qs({ status: tab, q: q.trim(), limit: 300 })}`);
      setItems(r.memories);
      setError(null);
      const c = await api.get<ListMemoriesResponse>(`/api/memories${qs({ status: "candidate", limit: 200 })}`);
      setCandidateCount(c.memories.length);
      const a = await api.get<ListMemoriesResponse>(`/api/memories${qs({ status: "active", limit: 300 })}`);
      setActiveAll(a.memories);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [tab, q]);
  useEffect(() => {
    const t = setTimeout(load, q ? 250 : 0);
    return () => clearTimeout(t);
  }, [load, q]);

  // deep link from global search: switch to the tab the memory lives in
  useEffect(() => {
    if (!focus) return;
    api.get<ListMemoriesResponse>(`/api/memories${qs({ status: "all", limit: 500 })}`).then((r) => {
      const m = r.memories.find((x) => x.id === focus);
      if (m && (["active", "candidate", "disabled", "superseded"] as string[]).includes(m.status)) setTab(m.status as Tab);
    }).catch(() => undefined);
  }, [focus]);

  /** One-click review with a real undo window: the card leaves the list now, the server call runs after the toast expires. */
  const review = (m: MemoryDTO, kind: "confirm" | "reject") => {
    const prev = items;
    setItems((l) => l?.filter((x) => x.id !== m.id) ?? l);
    setCandidateCount((n) => Math.max(0, n - 1));
    undoable({
      message: kind === "confirm" ? "Saved to memory." : "Rejected — I won’t remember that.",
      onUndo: () => {
        setItems(prev);
        setCandidateCount((n) => n + 1);
      },
      run: async () => {
        await api.post(`/api/memories/${m.id}/${kind}`);
        await load();
        await refreshStatus();
      },
      onError: (e) => {
        toast(errorMessage(e), "error");
        void load();
      },
    });
  };
  const disableWithUndo = (m: MemoryDTO) => {
    setActiveAll((l) => l.filter((x) => x.id !== m.id));
    setItems((l) => (tab === "active" ? l?.filter((x) => x.id !== m.id) ?? l : l));
    undoable({
      message: "Memory disabled — it won’t be used.",
      onUndo: () => void load(),
      run: async () => {
        await api.patch(`/api/memories/${m.id}`, { status: "disabled" });
        await load();
      },
      onError: (e) => {
        toast(errorMessage(e), "error");
        void load();
      },
    });
  };
  const conflicts = findConflicts(activeAll.map((m) => ({ id: m.id, content: m.content }))).filter((c) => !dismissed.includes(`${c.a.id}|${c.b.id}`));
  const dismissConflict = (c: Conflict) => {
    const next = [...dismissed, `${c.a.id}|${c.b.id}`];
    setDismissed(next);
    try {
      sensitiveStorage().setItem("pw.conflicts.dismissed", JSON.stringify(next));
    } catch {
      /* ignore */
    }
  };

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) toast(ok, "success");
      await load();
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  };

  return (
    <div className="mx-auto w-full max-w-4xl space-y-5 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="font-display text-3xl">Memories</h2>
          <p className="mt-1 max-w-xl text-sm text-ink-soft">What I remember about you. Edit, disable or delete anything. When something stops being true, supersede it — the old version is kept in history, never left contradicting the new one.</p>
        </div>
        <div className="flex gap-2">
          <Button onClick={async () => { setReindexing(true); await act(async () => { const r = await api.post<{ reindexed: number }>("/api/memories/reindex"); toast(`Reindexed ${r.reindexed} memories.`, "success"); }); setReindexing(false); }} loading={reindexing}><RefreshCw className="size-4" /> Reindex</Button>
          <Button variant="primary" onClick={() => setAdding(true)}><Plus className="size-4" /> Add memory</Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div role="tablist" className="inline-flex rounded-lg bg-surface-2 p-0.5">
          {TABS.map(([t, label]) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={cn("flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm", tab === t ? "bg-accent font-medium text-accent-ink shadow-sm" : "text-ink-soft hover:text-ink")}>
              {label}
              {t === "candidate" && candidateCount > 0 && <span className="rounded-full border border-current px-1.5 text-[11px]">{candidateCount}</span>}
            </button>
          ))}
        </div>
        <div className="relative min-w-48 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-ink-faint" aria-hidden />
          <input aria-label="Search memories" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search memories" className={cn(inputCls, "pl-8")} />
        </div>
      </div>

      {error && <Notice tone="danger">{error}</Notice>}
      {tab === "candidate" && items && items.length > 0 && (
        <Notice tone="info">These are things I think are worth remembering but wasn’t sure about — often because they’re sensitive or ambiguous. Nothing here is used until you say <b>Remember</b>. You can undo either choice for a few seconds.</Notice>
      )}
      {tab === "active" && conflicts.length > 0 && (
        <section aria-labelledby="conf-h" className="space-y-2.5 rounded-2xl border border-warn/40 bg-warn-soft/60 p-4">
          <h3 id="conf-h" className="flex items-center gap-2 text-sm font-medium text-warn"><AlertTriangle className="size-4" /> These may conflict <span className="font-normal opacity-80">— a suggestion, not a verdict</span></h3>
          {conflicts.map((c) => (
            <div key={`${c.a.id}|${c.b.id}`} className="rounded-xl bg-surface p-3 text-sm">
              <p className="text-xs text-ink-faint">{c.reason}</p>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                {[c.a, c.b].map((x, i) => {
                  const other = i === 0 ? c.b : c.a;
                  return (
                    <div key={x.id} className="flex flex-col justify-between gap-2 rounded-lg border border-line p-2.5">
                      <p>{x.content}</p>
                      <Button size="sm" onClick={() => { const m = activeAll.find((y) => y.id === other.id); if (m) disableWithUndo(m); }}>Keep this one</Button>
                    </div>
                  );
                })}
              </div>
              <button onClick={() => dismissConflict(c)} className="mt-2 text-xs text-ink-faint underline underline-offset-2 hover:text-ink">Both are fine — don’t show again</button>
            </div>
          ))}
        </section>
      )}
      {!items && !error && <SkeletonList rows={3} />}
      {items && items.length === 0 && (
        <EmptyState title={tab === "candidate" ? "Nothing to review" : q ? "No matches" : "No memories here yet"}>
          {tab === "active" && !q ? "Memories appear as we talk — or add one yourself. Ambiguous or sensitive things are always asked about first." : tab === "candidate" ? "When I’m unsure whether something is worth remembering, it waits here for you." : undefined}
        </EmptyState>
      )}
      <ul className="space-y-3">
        {items?.map((m) => (
          <MemoryCard
            key={m.id}
            m={m}
            highlight={m.id === focus}
            onSave={(content) => act(() => api.patch(`/api/memories/${m.id}`, { content }), "Memory updated.")}
            onConfirm={() => review(m, "confirm")}
            onReject={() => review(m, "reject")}
            onToggle={() => act(() => api.patch(`/api/memories/${m.id}`, { status: m.status === "disabled" ? "active" : "disabled" }), m.status === "disabled" ? "Memory enabled." : "Memory disabled — it won’t be used.")}
            onSupersede={() => setSuperseding(m)}
            onHistory={() => setHistory(m)}
            onDelete={() => setDeleting(m)}
          />
        ))}
      </ul>

      <AddMemory open={adding} onClose={() => setAdding(false)} onCreated={() => { setAdding(false); setTab("active"); load(); }} />
      <SupersedeModal m={superseding} onClose={() => setSuperseding(null)} onDone={() => { setSuperseding(null); load(); }} />
      <HistoryModal m={history} onClose={() => setHistory(null)} />
      <Modal open={!!deleting} onClose={() => setDeleting(null)} title="Delete memory?" footer={<><Button onClick={() => setDeleting(null)}>Cancel</Button><Button variant="danger" onClick={async () => { const m = deleting; setDeleting(null); if (m) await act(() => api.del(`/api/memories/${m.id}`), "Memory deleted."); }}>Delete</Button></>}>
        <p className="text-sm text-ink-soft">“{deleting?.content}” will be permanently removed, along with its embedding. To keep the history but stop using it, disable or supersede it instead.</p>
      </Modal>
    </div>
  );
}

function MemoryCard({ m, highlight, onSave, onConfirm, onReject, onToggle, onSupersede, onHistory, onDelete }: { m: MemoryDTO; highlight: boolean; onSave: (c: string) => void; onConfirm: () => void; onReject: () => void; onToggle: () => void; onSupersede: () => void; onHistory: () => void; onDelete: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(m.content);
  const weak = m.kind === "INFERENCE" || m.kind === "HYPOTHESIS";
  return (
    <li>
      <Card className={cn("p-4", highlight && "ring-2 ring-accent", m.status === "superseded" && "opacity-75")}>
        {editing ? (
          <div className="space-y-2">
            <textarea aria-label="Edit memory" rows={3} value={text} onChange={(e) => setText(e.target.value)} className={inputCls} />
            <div className="flex gap-2"><Button size="sm" variant="primary" onClick={() => { onSave(text.trim()); setEditing(false); }} disabled={!text.trim()}>Save</Button><Button size="sm" variant="ghost" onClick={() => { setText(m.content); setEditing(false); }}>Cancel</Button></div>
          </div>
        ) : (
          <p className={cn("text-[15px]", m.status === "superseded" && "line-through decoration-ink-faint")}>{m.content}</p>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
          <Badge tone={m.type === "episodic" ? "book" : "local"}>{m.type}</Badge>
          <Badge tone={weak ? "warn" : "neutral"}>{m.kind.toLowerCase().replace("_", " ")}</Badge>
          {m.domain && <Badge>{m.domain}</Badge>}
          <Badge>{m.permanence.replace("_", " ")}</Badge>
          <span className="text-ink-faint">{pct(m.confidence)} confidence · importance {pct(m.importance)}</span>
          {m.userConfirmed && <Badge tone="accent"><Check className="size-3" /> confirmed</Badge>}
          <span className="text-ink-faint">· {timeAgo(m.createdAt)}</span>
          {m.expiresAt && <span className="text-ink-faint">· expires {formatDateTime(m.expiresAt)}</span>}
          {m.sourceConversationId && <Link className="text-accent underline underline-offset-2" href={`/c/${m.sourceConversationId}`}>source conversation</Link>}
          {m.supersededBy && <span className="text-ink-faint">· replaced by a newer memory</span>}
        </div>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {m.status === "candidate" && (<><Button size="sm" variant="primary" onClick={onConfirm}><Check className="size-3.5" /> Remember</Button><Button size="sm" onClick={onReject}><X className="size-3.5" /> Reject</Button></>)}
          {(m.status === "active" || m.status === "candidate") && <Button size="sm" onClick={() => setEditing(true)}><Pencil className="size-3.5" /> Edit</Button>}
          {m.status === "active" && <Button size="sm" onClick={onSupersede} title="This is no longer true — replace it"><Replace className="size-3.5" /> No longer true…</Button>}
          {(m.status === "active" || m.status === "disabled") && <Button size="sm" variant="ghost" onClick={onToggle}>{m.status === "disabled" ? "Enable" : "Disable"}</Button>}
          <Button size="sm" variant="ghost" onClick={onHistory}><History className="size-3.5" /> History</Button>
          <Button size="sm" variant="ghost" onClick={onDelete} aria-label="Delete memory"><Trash2 className="size-3.5" /></Button>
        </div>
      </Card>
    </li>
  );
}

function AddMemory({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const { toast } = useApp();
  const [content, setContent] = useState("");
  const [type, setType] = useState<MemoryType>("semantic");
  const [kind, setKind] = useState<StatementKind>("FACT");
  const [permanence, setPermanence] = useState<Permanence>("long_term");
  const [importance, setImportance] = useState(0.6);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await api.post("/api/memories", { content: content.trim(), type, kind, permanence, importance });
      setContent("");
      toast("Memory added.", "success");
      onCreated();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="Add a memory" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!content.trim()} onClick={submit}><Brain className="size-4" /> Remember</Button></>}>
      <div className="space-y-3">
        <div><div className="flex items-center justify-between gap-2"><FieldLabel>What should I remember?</FieldLabel></div><textarea aria-label="Memory text" rows={3} value={content} onChange={(e) => setContent(e.target.value)} className={inputCls} placeholder="e.g. I prefer to do deep work in the mornings." /></div>
        <div className="grid grid-cols-2 gap-3">
          <div><FieldLabel>Type</FieldLabel><select aria-label="Type" value={type} onChange={(e) => setType(e.target.value as MemoryType)} className={inputCls}><option value="semantic">Long-term (stable)</option><option value="episodic">Event (something that happened)</option></select></div>
          <div><FieldLabel>Kind</FieldLabel><select aria-label="Kind" value={kind} onChange={(e) => setKind(e.target.value as StatementKind)} className={inputCls}>{STATEMENT_KINDS.map((k) => <option key={k} value={k}>{k.toLowerCase().replace("_", " ")}</option>)}</select></div>
          <div><FieldLabel>Permanence</FieldLabel><select aria-label="Permanence" value={permanence} onChange={(e) => setPermanence(e.target.value as Permanence)} className={inputCls}><option value="long_term">Long term</option><option value="medium_term">Medium term</option><option value="temporary">Temporary</option></select></div>
          <div><FieldLabel hint={pct(importance)}>Importance</FieldLabel><input aria-label="Importance" type="range" min={0} max={1} step={0.05} value={importance} onChange={(e) => setImportance(Number(e.target.value))} className="mt-2 w-full accent-[var(--accent)]" /></div>
        </div>
      </div>
    </Modal>
  );
}

function SupersedeModal({ m, onClose, onDone }: { m: MemoryDTO | null; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => setContent(""), [m]);
  const submit = async () => {
    if (!m) return;
    setBusy(true);
    try {
      await api.post(`/api/memories/${m.id}/supersede`, { content: content.trim() });
      toast("Replaced — the old memory is kept in history.", "success");
      onDone();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={!!m} onClose={onClose} title="This is no longer true" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!content.trim()} onClick={submit}>Replace memory</Button></>}>
      <p className="rounded-lg bg-surface-2 px-3 py-2 text-sm text-ink-soft line-through">{m?.content}</p>
      <div className="mt-3"><FieldLabel>What is true now?</FieldLabel><textarea aria-label="Replacement memory" rows={3} value={content} onChange={(e) => setContent(e.target.value)} className={inputCls} /></div>
    </Modal>
  );
}

function HistoryModal({ m, onClose }: { m: MemoryDTO | null; onClose: () => void }) {
  const [events, setEvents] = useState<MemEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setEvents(null);
    setError(null);
    if (!m) return;
    api.get<{ events: MemEvent[] }>(`/api/memories/${m.id}/events`).then((r) => setEvents(r.events)).catch((e) => setError(errorMessage(e)));
  }, [m]);
  const show = (v: unknown) => (v == null ? "" : typeof v === "string" ? v : typeof v === "object" && v && "content" in v ? String((v as { content: unknown }).content) : JSON.stringify(v));
  return (
    <Modal open={!!m} onClose={onClose} title="Memory history">
      {error && <Notice tone="danger">{error}</Notice>}
      {!events && !error && <Spinner />}
      {events && events.length === 0 && <p className="text-sm text-ink-faint">No events recorded.</p>}
      <ol className="space-y-3">
        {events?.map((e) => (
          <li key={e.id} className="border-l-2 border-line pl-3 text-sm">
            <div className="flex items-center gap-2"><Badge tone="accent">{e.eventType.replace("_", " ")}</Badge><span className="text-xs text-ink-faint">{formatDateTime(e.createdAt)}</span></div>
            {show(e.before) && <p className="mt-1 text-ink-faint line-through">{show(e.before)}</p>}
            {show(e.after) && <p className="mt-1">{show(e.after)}</p>}
            {e.reason && <p className="mt-0.5 text-xs text-ink-faint">{e.reason}</p>}
          </li>
        ))}
      </ol>
    </Modal>
  );
}
