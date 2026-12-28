"use client";
import { ArrowUpRight, PanelRightClose, Pencil } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { ContextEditorModal } from "@/components/context/ContextEditor";
import { Badge, IconButton, Spinner } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { bodyPreview, timeAgo } from "@/lib/format";
import type { ListContextResponse } from "@/shared/api";
import { CONTEXT_DOC_SLUGS, CONTEXT_DOC_TITLES, type ContextDocDTO, type ContextDocSlug } from "@/shared/types";

/** Right-hand “Life Context” panel: the 20 domains, which ones the last answer used, quick edit. */
export function LifeContextPanel({ used, refreshKey, onCollapse }: { used: Set<ContextDocSlug>; refreshKey: number; onCollapse?: () => void }) {
  const [docs, setDocs] = useState<ContextDocDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<ContextDocSlug | null>(null);

  useEffect(() => {
    let off = false;
    api.get<ListContextResponse>("/api/context").then((r) => !off && (setDocs(r.docs), setError(null))).catch((e) => !off && setError(errorMessage(e)));
    return () => {
      off = true;
    };
  }, [refreshKey, editing]);

  const bySlug = new Map(docs?.map((d) => [d.slug, d]));
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-line px-4 py-3">
        <div>
          <h2 className="font-display text-base">Life Context</h2>
          <p className="text-xs text-ink-faint">What I can draw on — only what’s relevant is used.</p>
        </div>
        {onCollapse && <IconButton label="Collapse life context panel" onClick={onCollapse}><PanelRightClose className="size-4" /></IconButton>}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {error && <p className="p-3 text-sm text-danger">{error}</p>}
        {!docs && !error && <div className="flex justify-center py-8"><Spinner /></div>}
        {docs && (
          <ul className="space-y-0.5">
            {CONTEXT_DOC_SLUGS.map((slug) => {
              const d = bySlug.get(slug);
              const preview = d ? bodyPreview(d.content, CONTEXT_DOC_TITLES[slug], 90) : "";
              return (
                <li key={slug} className="group relative rounded-lg hover:bg-surface-2">
                  <button onClick={() => setEditing(slug)} className="w-full px-3 py-2 text-left" aria-label={`Edit ${CONTEXT_DOC_TITLES[slug]}`}>
                    <div className="flex items-center gap-1.5">
                      <span className="text-sm font-medium">{CONTEXT_DOC_TITLES[slug]}</span>
                      {used.has(slug) && <Badge tone="local" title="Used in the latest answer">used</Badge>}
                      <Pencil className="ml-auto size-3 text-ink-faint opacity-0 group-hover:opacity-100" aria-hidden />
                    </div>
                    <div className="truncate text-xs text-ink-faint">{preview || "Empty — tell me about this area"}</div>
                    {d && d.version > 0 && <div className="text-[11px] text-ink-faint/80">v{d.version} · {timeAgo(d.updatedAt)}</div>}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <div className="flex flex-col gap-1 border-t border-line p-3 text-sm">
        <Link href="/context/build" className="flex items-center justify-between text-accent hover:underline">Build My Life Context <ArrowUpRight className="size-3.5" /></Link>
        <Link href="/context" className="flex items-center justify-between text-ink-soft hover:underline">Open Life Context page <ArrowUpRight className="size-3.5" /></Link>
      </div>
      <ContextEditorModal slug={editing} title={editing ? CONTEXT_DOC_TITLES[editing] : ""} onClose={() => setEditing(null)} />
    </div>
  );
}
