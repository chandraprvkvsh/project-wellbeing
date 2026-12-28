"use client";
import { Copy, ExternalLink, Eye, FileUp, MoreHorizontal, Pencil, RefreshCw, RotateCcw, Search, ShieldAlert, Sparkles, Trash2 } from "lucide-react";
import { Badge, Button, Card, IconButton, Menu, Progress, Switch } from "@/components/ui";
import { fmtTokens, fmtUsd, sourceActions, sourceStatus } from "@/components/knowledge/status";
import { cn } from "@/lib/cn";
import { timeAgo } from "@/lib/format";
import type { KnowledgeSourceDTO } from "@/shared/types";

export interface SourceHandlers {
  inspect: (s: KnowledgeSourceDTO) => void;
  toggle: (s: KnowledgeSourceDTO, enabled: boolean) => void;
  edit: (s: KnowledgeSourceDTO) => void;
  replace: (s: KnowledgeSourceDTO) => void;
  reindex: (s: KnowledgeSourceDTO) => void;
  test: (s: KnowledgeSourceDTO) => void;
  contextual: (s: KnowledgeSourceDTO) => void;
  remove: (s: KnowledgeSourceDTO) => void;
  notDuplicate: (s: KnowledgeSourceDTO) => void;
  upload: (s: KnowledgeSourceDTO) => void;
}

export function SourceCard({ s, selected, onSelect, busy, h }: { s: KnowledgeSourceDTO; selected: boolean; onSelect: (checked: boolean) => void; busy: boolean; h: SourceHandlers }) {
  const st = sourceStatus(s);
  const a = sourceActions(s);
  const frac = s.chunkCount ? s.embeddedChunkCount / s.chunkCount : 0;
  const dim = s.enabled === false;
  const items = [
    ...(a.canTest ? [{ label: "Test retrieval…", icon: <Search className="size-3.5" />, onClick: () => h.test(s) }] : []),
    { label: "Edit details…", icon: <Pencil className="size-3.5" />, onClick: () => h.edit(s) },
    ...(a.canReplace ? [{ label: "Replace file…", icon: <FileUp className="size-3.5" />, onClick: () => h.replace(s) }] : []),
    ...(a.canReindex ? [{ label: a.canRetry ? "Retry indexing" : "Re-index", icon: <RefreshCw className="size-3.5" />, onClick: () => h.reindex(s) }] : []),
    ...(a.canContextual ? [{ label: "Improve retrieval (contextual)…", icon: <Sparkles className="size-3.5" />, onClick: () => h.contextual(s) }] : []),
    "sep" as const,
    { label: "Delete", icon: <Trash2 className="size-3.5" />, onClick: () => h.remove(s), danger: true },
  ];
  return (
    <Card className={cn("p-4 transition-opacity", dim && "opacity-70", selected && "ring-2 ring-accent/40")} data-testid="source-card" data-source-id={s.id}>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <input type="checkbox" aria-label={`Select ${s.title}`} checked={selected} onChange={(e) => onSelect(e.target.checked)} className="mt-1.5 size-4 shrink-0 accent-[var(--color-accent)]" />
        <div className="min-w-0 flex-1 basis-64">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="font-display text-lg leading-snug">{s.title}</h3>
            <Badge tone={s.visibility === "USER_PRIVATE" ? "doc" : "book"}>{s.visibility === "USER_PRIVATE" ? "USER_PRIVATE" : "PUBLIC"}</Badge>
          </div>
          <p className="text-sm text-ink-soft">{[s.author, s.publicationYear].filter(Boolean).join(" · ") || "Unknown author"}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <Badge tone={st.tone} title={st.detail ?? undefined}>{st.label}</Badge>
            <Badge>{s.category}</Badge>
            {s.tier ? <Badge title="Reading-list tier: 1 core · 2 extended · 3 deep">Tier {s.tier}</Badge> : null}
            {s.contextual && <Badge tone="accent" title="Passages carry a short context note that helps search find them"><Sparkles className="size-3" /> Contextual</Badge>}
            {(s.suspiciousChunks ?? 0) > 0 && <Badge tone="warn" title="These passages read like instructions aimed at an AI. They are kept but ranked lower and always treated as plain text."><ShieldAlert className="size-3" /> {s.suspiciousChunks} flagged</Badge>}
            {s.license && <span className="text-xs text-ink-faint">License: {s.license}</span>}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {s.acquisitionStatus === "needs_upload" && s.ingestionStatus === "not_ingested" ? (
            <Button size="sm" variant="primary" onClick={() => h.upload(s)}><FileUp className="size-3.5" /> Upload your copy</Button>
          ) : (
            a.canToggle && <Switch checked={s.enabled !== false} onChange={(v) => h.toggle(s, v)} label={s.enabled === false ? `Enable ${s.title}` : `Disable ${s.title}`} disabled={busy} />
          )}
          {a.canRetry && <Button size="sm" onClick={() => h.reindex(s)} disabled={busy}><RotateCcw className="size-3.5" /> Retry</Button>}
          <IconButton label="Inspect" onClick={() => h.inspect(s)}><Eye className="size-4" /></IconButton>
          <Menu trigger={<IconButton label={`More actions for ${s.title}`}><MoreHorizontal className="size-4" /></IconButton>} items={items} />
        </div>
      </div>

      {st.key === "indexing" && s.indexing && <Progress value={s.indexing.progress} label={`Indexing ${s.title}`} className="mt-3" />}

      {s.chunkCount > 0 && st.key !== "indexing" && (
        <div className="mt-3 grid gap-x-6 gap-y-1 text-xs text-ink-faint sm:grid-cols-[auto_auto_1fr]">
          <span>{s.documentCount} doc{s.documentCount === 1 ? "" : "s"}{s.version && s.version > 1 ? ` · v${s.version}` : ""} · {s.chunkCount.toLocaleString()} chunks · {fmtTokens(s.tokenCount)} tokens</span>
          <span>Indexed {s.lastIndexedAt ? timeAgo(s.lastIndexedAt) : "never"}{s.embedCostUsd ? ` · embed cost ≈ ${fmtUsd(s.embedCostUsd)}` : ""}</span>
          <span className="flex items-center gap-2">Embeddings <Progress value={frac} className="max-w-40 flex-1" /> <span className="tabular-nums">{s.embeddedChunkCount}/{s.chunkCount}</span></span>
        </div>
      )}

      {s.duplicateOf && (
        <p className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-warn-soft px-2.5 py-1.5 text-xs text-warn">
          <Copy className="size-3.5 shrink-0" aria-hidden /> Looks like another edition of “{s.duplicateOf.title}”. The other copy is preferred when answering.
          <button type="button" className="ml-auto underline underline-offset-2" onClick={() => h.notDuplicate(s)}>These are different books</button>
        </p>
      )}
      {st.detail && ["failed", "partial", "update_pending", "missing", "stale", "needs_file"].includes(st.key) && (
        <p className={cn("mt-2 text-xs", st.key === "failed" ? "text-danger" : "text-ink-soft")}>{st.detail}</p>
      )}
      {s.lastError && ["failed", "partial", "update_pending"].includes(st.key) && <p className="mt-1 break-words rounded-lg bg-surface-2 px-2.5 py-1.5 font-mono text-[11px] text-ink-faint">{s.lastError}</p>}
      {s.sourceUrl && /^https?:\/\//i.test(s.sourceUrl) && (
        <a href={s.sourceUrl} target="_blank" rel="noopener noreferrer" className="mt-1.5 inline-flex max-w-full items-center gap-1 truncate text-xs text-accent underline underline-offset-2">
          <ExternalLink className="size-3 shrink-0" /> {s.sourceUrl}
        </a>
      )}
    </Card>
  );
}
