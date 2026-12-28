"use client";
import { OriginalStory } from "./StoryArchive";
import { History, RotateCcw, Save, Wand2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useApp } from "@/components/AppProvider";
import { Badge, Button, Modal, Notice, Spinner, inputCls } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatDateTime, pct, timeAgo } from "@/lib/format";
import type { ContextDiffResponse, ContextVersionWithContent, GetContextResponse } from "@/shared/api";
import type { ContextDocDTO, ContextDocSlug, ContextVersionDTO } from "@/shared/types";

export function SimpleMarkdown({ children }: { children: string }) {
  return (
    <div className="answer">
      <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={(u) => (/^(https?:|mailto:)/i.test(u) ? u : "")}>
        {children || "*Nothing here yet.*"}
      </ReactMarkdown>
    </div>
  );
}

type Tab = "edit" | "preview" | "history" | "evidence";

export function ContextEditor({ slug, initialTab = "edit", onChanged }: { slug: ContextDocSlug; initialTab?: Tab; onChanged?: (doc: ContextDocDTO) => void }) {
  const { toast } = useApp();
  const [data, setData] = useState<GetContextResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [summary, setSummary] = useState("");
  const [tab, setTab] = useState<Tab>(initialTab);
  const [saving, setSaving] = useState(false);
  const [regen, setRegen] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api.get<GetContextResponse>(`/api/context/${slug}`);
      setData(r);
      setDraft(r.doc.content);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [slug]);
  useEffect(() => {
    setData(null);
    load();
  }, [load]);

  const dirty = data ? draft !== data.doc.content : false;
  const versions = useMemo(() => [...(data?.versions ?? [])].sort((a, b) => b.version - a.version), [data]);

  const save = async () => {
    setSaving(true);
    try {
      const doc = await api.put<ContextDocDTO>(`/api/context/${slug}`, { content: draft, changeSummary: summary.trim() || undefined });
      setSummary("");
      toast("Saved as a new version.", "success");
      await load();
      onChanged?.(doc);
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setSaving(false);
    }
  };
  const regenerate = async () => {
    setRegen(true);
    try {
      const doc = await api.post<ContextDocDTO>(`/api/context/${slug}/regenerate`);
      toast("Regenerated from your evidence — saved as a new version.", "success");
      await load();
      onChanged?.(doc);
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setRegen(false);
    }
  };

  if (error) return <Notice tone="danger">{error}</Notice>;
  if (!data) return <div className="flex justify-center py-12"><Spinner /></div>;

  const tabs: Array<[Tab, string]> = [["edit", "Edit"], ["preview", "Preview"], ["history", `History (${versions.length})`], ["evidence", "Evidence"]];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div role="tablist" className="inline-flex rounded-lg bg-surface-2 p-0.5">
          {tabs.map(([t, label]) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={cn("rounded-md px-3 py-1 text-[13px]", tab === t ? "bg-surface font-medium shadow-sm" : "text-ink-soft hover:text-ink")}>
              {label}
            </button>
          ))}
        </div>
        <span className="text-xs text-ink-faint">v{data.doc.version} · updated {timeAgo(data.doc.updatedAt)}</span>
        <div className="ml-auto flex gap-1.5">
          <Button size="sm" onClick={regenerate} loading={regen} title="Rewrite this document from approved evidence and memories (saved as a new version)">
            <Wand2 className="size-3.5" /> Regenerate with AI
          </Button>
        </div>
      </div>

      {tab === "edit" && (
        <>
          <textarea aria-label={`${data.doc.title} (Markdown)`} value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck className={cn(inputCls, "min-h-[340px] resize-y font-mono text-[13px] leading-relaxed")} />
          <div className="flex flex-wrap items-center gap-2">
            <input aria-label="What changed? (optional)" placeholder="What changed? (optional)" value={summary} onChange={(e) => setSummary(e.target.value)} className={cn(inputCls, "min-w-0 flex-1")} />
            <Button variant="primary" onClick={save} loading={saving} disabled={!dirty}>
              <Save className="size-4" /> Save new version
            </Button>
            {dirty && <Button variant="ghost" onClick={() => setDraft(data.doc.content)}>Discard</Button>}
          </div>
          <p className="text-xs text-ink-faint">Saving never overwrites history — each save creates a new version you can diff or restore. The Markdown file in <code>data/context/{slug}.md</code> stays human-readable.</p>
        </>
      )}
      {tab === "preview" && <div className="rounded-xl border border-line bg-surface p-4"><SimpleMarkdown>{draft}</SimpleMarkdown></div>}
      {tab === "history" && <History_ slug={slug} versions={versions} current={data.doc.version} onRestored={async (doc) => { await load(); onChanged?.(doc); }} />}
      {tab === "evidence" && <Evidence doc={data.doc} latest={versions[0]} />}
    </div>
  );
}

function History_({ slug, versions, current, onRestored }: { slug: ContextDocSlug; versions: ContextVersionDTO[]; current: number; onRestored: (d: ContextDocDTO) => void }) {
  const { toast } = useApp();
  const [sel, setSel] = useState<number | null>(null);
  const [content, setContent] = useState<ContextVersionWithContent | null>(null);
  const [diff, setDiff] = useState<ContextDiffResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);

  useEffect(() => {
    if (sel == null) return;
    setContent(null);
    setDiff(null);
    api.get<ContextVersionWithContent>(`/api/context/${slug}/versions/${sel}`).then(setContent).catch((e) => toast(errorMessage(e), "error"));
    if (sel !== current) api.get<ContextDiffResponse>(`/api/context/${slug}/diff?from=${sel}&to=${current}`).then(setDiff).catch(() => undefined);
  }, [sel, slug, current, toast]);

  const restore = async () => {
    if (sel == null) return;
    setBusy(true);
    try {
      const doc = await api.post<ContextDocDTO>(`/api/context/${slug}/restore`, { version: sel });
      toast(`Restored v${sel} as a new version.`, "success");
      setConfirmRestore(false);
      setSel(null);
      onRestored(doc);
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-3 md:grid-cols-[220px_1fr]">
      <ul className="max-h-[420px] space-y-1 overflow-y-auto">
        {versions.map((v) => (
          <li key={v.version}>
            <button onClick={() => setSel(v.version)} className={cn("w-full rounded-lg border px-2.5 py-2 text-left text-sm", sel === v.version ? "border-accent bg-accent-soft" : "border-line hover:bg-surface-2")}>
              <div className="flex items-center gap-1.5">
                <span className="font-medium">v{v.version}</span>
                {v.version === current && <Badge tone="accent">current</Badge>}
                <Badge>{v.source}</Badge>
              </div>
              <div className="text-xs text-ink-faint">{formatDateTime(v.createdAt)}</div>
              {v.changeSummary && <div className="line-clamp-2 text-xs text-ink-soft">{v.changeSummary}</div>}
            </button>
          </li>
        ))}
      </ul>
      <div className="min-w-0">
        {sel == null ? (
          <p className="flex items-center gap-2 py-8 text-sm text-ink-faint"><History className="size-4" /> Select a version to inspect it, compare it with the current text, or restore it.</p>
        ) : !content ? (
          <Spinner />
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-display text-base">Version {sel}{sel === current ? " (current)" : ""}</h3>
              {sel !== current && <Button size="sm" onClick={() => setConfirmRestore(true)}><RotateCcw className="size-3.5" /> Restore this version</Button>}
            </div>
            {diff && (() => {
              const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
              const added = diff.parts.filter((p) => p.added).reduce((n, p) => n + words(p.value), 0);
              const removed = diff.parts.filter((p) => p.removed).reduce((n, p) => n + words(p.value), 0);
              return (
                <div>
                  <h4 className="mb-1 text-xs font-medium uppercase tracking-wide text-ink-faint">What changed since v{sel}</h4>
                  <p className="mb-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-soft">
                    {added === 0 && removed === 0 ? "No wording changes." : <><span><ins className="rounded bg-local-soft px-1 text-local underline decoration-2 underline-offset-2">added</ins> {added} word{added === 1 ? "" : "s"}</span><span><del className="rounded bg-danger-soft px-1 text-danger">removed</del> {removed} word{removed === 1 ? "" : "s"}</span></>}
                  </p>
                  <pre aria-label={`Differences between version ${sel} and the current version`} className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-surface p-3 font-mono text-[12.5px] leading-relaxed">
                    {diff.parts.map((p, i) =>
                      p.added ? <ins key={i} className="rounded-sm bg-local-soft text-local underline decoration-2 underline-offset-2"><span className="sr-only">[added: </span>{p.value}<span className="sr-only">]</span></ins>
                      : p.removed ? <del key={i} className="rounded-sm bg-danger-soft text-danger"><span className="sr-only">[removed: </span>{p.value}<span className="sr-only">]</span></del>
                      : <span key={i}>{p.value}</span>,
                    )}
                  </pre>
                </div>
              );
            })()}
            <div>
              <h4 className="mb-1 text-xs font-medium uppercase tracking-wide text-ink-faint">Content at v{sel}</h4>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-3 font-mono text-[12.5px] leading-relaxed">{content.content}</pre>
            </div>
            {content.evidence.length > 0 && <p className="text-xs text-ink-faint">{content.evidence.length} evidence statements recorded with this version.</p>}
          </div>
        )}
      </div>
      <Modal open={confirmRestore} onClose={() => setConfirmRestore(false)} title={`Restore v${sel}?`} footer={<><Button onClick={() => setConfirmRestore(false)}>Cancel</Button><Button variant="primary" loading={busy} onClick={restore}>Restore</Button></>}>
        <p className="text-sm text-ink-soft">This creates a new version with the old text. Nothing is deleted — you can always go back.</p>
      </Modal>
    </div>
  );
}

function Evidence({ doc, latest }: { doc: ContextDocDTO; latest?: ContextVersionDTO }) {
  const ev = latest?.evidence ?? [];
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {doc.generatedFromConversations && <Badge tone="accent">Generated from conversations</Badge>}
        <Badge>{doc.evidenceCount} evidence statements</Badge>
        <Badge>mean confidence {pct(doc.confidence)}</Badge>
      </div>
      {ev.length === 0 ? (
        <p className="py-6 text-sm text-ink-faint">No structured evidence is attached to this document yet. Evidence appears when context is built from your narrative or from conversations.</p>
      ) : (
        <ul className="space-y-2">
          {ev.map((s, i) => (
            <li key={i} className="rounded-xl border border-line bg-surface p-3">
              <p className="text-sm">{s.statement}</p>
              {s.sourceRef && s.source === "interview" && <OriginalStory batchId={s.sourceRef} />}
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-ink-faint">
                <Badge tone={s.kind === "FACT" ? "local" : s.kind === "INFERENCE" || s.kind === "HYPOTHESIS" ? "warn" : "neutral"}>{s.kind.toLowerCase().replace("_", " ")}</Badge>
                <span>{pct(s.confidence)} confidence</span>
                <span>· {s.permanence.replace("_", " ")}</span>
                <span>· from {s.source}{s.sourceRef ? ` (${s.sourceRef.slice(0, 8)})` : ""}</span>
                <span>· {s.userConfirmed ? "confirmed by you" : "not yet confirmed"}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ContextEditorModal({ slug, title, onClose, onChanged, initialTab }: { slug: ContextDocSlug | null; title: string; onClose: () => void; onChanged?: (doc: ContextDocDTO) => void; initialTab?: Tab }) {
  return (
    <Modal open={!!slug} onClose={onClose} title={title} wide>
      {slug && <ContextEditor slug={slug} onChanged={onChanged} initialTab={initialTab} />}
    </Modal>
  );
}
