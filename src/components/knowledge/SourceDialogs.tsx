"use client";
import { useEffect, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { fmtTokens, fmtUsd } from "@/components/knowledge/status";
import { Button, FieldLabel, Modal, Notice, Spinner, inputCls } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { KnowledgeSourceDTO } from "@/shared/types";

/** Edit title/author/year/category/authority/notes. Changes show up in citations immediately. */
export function EditSourceModal({ source, categories, onClose, onSaved }: { source: KnowledgeSourceDTO | null; categories: string[]; onClose: () => void; onSaved: () => void }) {
  const { toast } = useApp();
  const [f, setF] = useState({ title: "", author: "", year: "", category: "", authority: 50, notes: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!source) return;
    setF({ title: source.title, author: source.author ?? "", year: source.publicationYear?.toString() ?? "", category: source.category, authority: Math.round(source.authority * 100), notes: source.notes ?? "" });
    setError(null);
  }, [source]);
  const save = async () => {
    if (!source) return;
    const year = f.year.trim() === "" ? null : Number(f.year);
    if (year !== null && (!Number.isInteger(year) || year < -3000 || year > 2100)) return setError("Year must be a whole number, e.g. 1996.");
    if (!f.title.trim()) return setError("A title is required.");
    setBusy(true);
    try {
      await api.patch(`/api/knowledge/sources/${source.id}`, { title: f.title.trim(), author: f.author.trim() || null, publicationYear: year, category: f.category.trim() || "general", authority: f.authority / 100, notes: f.notes.trim() || null });
      toast("Saved. Citations use the new details right away.", "success");
      onSaved();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={!!source} onClose={onClose} title="Edit source details" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={save}>Save</Button></>}>
      <form onSubmit={(e) => { e.preventDefault(); save(); }} className="space-y-3">
        {error && <Notice tone="danger">{error}</Notice>}
        <div><FieldLabel>Title</FieldLabel><input aria-label="Title" className={inputCls} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} maxLength={300} autoFocus /></div>
        <div className="grid gap-3 sm:grid-cols-[1fr_7rem]">
          <div><FieldLabel>Author</FieldLabel><input aria-label="Author" className={inputCls} value={f.author} onChange={(e) => setF({ ...f, author: e.target.value })} maxLength={200} /></div>
          <div><FieldLabel>Year</FieldLabel><input aria-label="Year" inputMode="numeric" className={inputCls} value={f.year} onChange={(e) => setF({ ...f, year: e.target.value })} placeholder="e.g. 1996" /></div>
        </div>
        <div>
          <FieldLabel hint="Used to match questions to the right books">Category</FieldLabel>
          <input aria-label="Category" list="kb-categories" className={inputCls} value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} maxLength={60} />
          <datalist id="kb-categories">{categories.map((c) => <option key={c} value={c} />)}</datalist>
        </div>
        <div>
          <FieldLabel hint="How much weight this source gets when evidence is ranked">Trust level: {f.authority}%</FieldLabel>
          <input aria-label="Trust level" type="range" min={0} max={100} step={5} value={f.authority} onChange={(e) => setF({ ...f, authority: Number(e.target.value) })} className="w-full accent-[var(--color-accent)]" />
        </div>
        <div><FieldLabel>Your notes</FieldLabel><textarea aria-label="Notes" rows={3} className={cn(inputCls, "resize-y")} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} maxLength={2000} /></div>
      </form>
    </Modal>
  );
}

interface Estimate { title: string; alreadyContextual: boolean; chunks: number; chunksWithPrefix: number; inputTokens: number; outputTokens: number; usd: number; note: string }

/** Contextual retrieval: shows the cost estimate BEFORE spending anything, then re-indexes on confirm. */
export function ContextualModal({ source, onClose, onStarted }: { source: KnowledgeSourceDTO | null; onClose: () => void; onStarted: () => void }) {
  const { toast } = useApp();
  const [est, setEst] = useState<Estimate | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setEst(null);
    setError(null);
    if (!source) return;
    api.get<Estimate>(`/api/knowledge/sources/${source.id}/contextual`).then(setEst).catch((e) => setError(errorMessage(e)));
  }, [source]);
  const go = async () => {
    if (!source) return;
    setBusy(true);
    try {
      await api.post(`/api/knowledge/sources/${source.id}/contextual`, { confirm: true });
      toast("Improving retrieval — the current version keeps working until the new one is ready.", "success");
      onStarted();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={!!source} onClose={onClose} title="Improve retrieval for this source" footer={<><Button onClick={onClose}>Not now</Button><Button variant="primary" loading={busy} disabled={!est || est.chunks === 0} onClick={go}>{est ? `Start (≈ ${fmtUsd(est.usd)})` : "Start"}</Button></>}>
      <div className="space-y-3 text-sm">
        <p className="text-ink-soft">The AI writes a one-line “where am I in the book” note for every passage. Search then finds passages even when the question uses different words than the text. The notes are for search only — citations still show the original text.</p>
        {error && <Notice tone="danger">{error}</Notice>}
        {!est && !error && <div className="flex items-center gap-2 text-ink-faint"><Spinner className="size-4" /> Estimating cost…</div>}
        {est && (
          <dl className="grid grid-cols-[9rem_1fr] gap-y-1.5 rounded-xl bg-surface-2 p-3">
            <dt className="text-ink-faint">Source</dt><dd className="font-medium">{est.title}</dd>
            <dt className="text-ink-faint">Passages to process</dt><dd>{est.chunks.toLocaleString()} <span className="text-ink-faint">({est.chunksWithPrefix.toLocaleString()} already done)</span></dd>
            <dt className="text-ink-faint">Model usage</dt><dd>≈ {fmtTokens(est.inputTokens)} input + {fmtTokens(est.outputTokens)} output tokens</dd>
            <dt className="text-ink-faint">Estimated cost</dt><dd className="font-medium">{fmtUsd(est.usd)}</dd>
          </dl>
        )}
        {est && <p className="text-xs text-ink-faint">{est.note} The AI service is the only thing that sees the book text for this.</p>}
      </div>
    </Modal>
  );
}
