"use client";
import { ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import { evidenceMeta, evidenceTitle, type CitationTarget } from "@/components/chat/evidence";
import { Badge, Drawer, Spinner } from "@/components/ui";
import { api } from "@/lib/api";
import { pct } from "@/lib/format";
import type { KnowledgeChunkResponse, PassageResponse } from "@/shared/api";

interface Detail {
  before?: string | null;
  after?: string | null;
  license?: string | null;
  url?: string | null;
}

export function SourceDrawer({ target, messageId, onClose }: { target: CitationTarget | null; messageId: string | null; onClose: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setDetail(null);
    const ev = target?.evidence;
    if (!ev) return;
    let cancelled = false;
    const isKnowledge = ev.type === "BOOK" || ev.type === "RESEARCH" || ev.type === "USER_DOCUMENT";
    const load = async (): Promise<Detail | null> => {
      if (isKnowledge && ev.source.chunkId) {
        const c = await api.get<KnowledgeChunkResponse>(`/api/knowledge/chunks/${ev.source.chunkId}`);
        return { before: c.before, after: c.after, license: c.license, url: c.sourceUrl };
      }
      if (messageId && !messageId.startsWith("tmp-")) {
        const p = await api.get<PassageResponse>(`/api/messages/${messageId}/passage?evidenceId=${encodeURIComponent(ev.id)}`);
        return { before: p.before, after: p.after, license: p.license, url: p.url };
      }
      return null;
    };
    setLoading(true);
    load()
      .then((d) => !cancelled && setDetail(d))
      .catch(() => undefined) // the retrieved passage below is already shown; the fuller context is optional
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [target, messageId]);

  const ev = target?.evidence;
  const web = target?.web;
  const meta = ev ? evidenceMeta(ev.type) : null;
  const rawUrl = detail?.url ?? ev?.source.url ?? web?.url ?? null;
  const url = rawUrl && /^https?:\/\//i.test(rawUrl) ? rawUrl : null; // never render javascript:/data: links

  return (
    <Drawer open={!!target} onClose={onClose} title="Source" width="sm:w-[440px]">
      {target && (
        <div className="space-y-4 p-4">
          <div className="flex flex-wrap items-center gap-1.5">
            {meta ? (
              <Badge tone={meta.tone}>
                {meta.icon} {meta.name}
              </Badge>
            ) : (
              <Badge tone="web">Web</Badge>
            )}
            <Badge>{meta?.scope ?? "Web"}</Badge>
            {ev?.source.visibility === "USER_PRIVATE" && <Badge tone="doc">Private</Badge>}
            <span className="ml-auto font-mono text-xs text-ink-faint">[{target.label}]</span>
          </div>
          <div>
            <h3 className="font-display text-xl leading-snug">{ev ? evidenceTitle(ev) : web?.title}</h3>
            {ev && (
              <p className="mt-1 text-sm text-ink-soft">
                {[ev.source.author, ev.source.publicationYear, ev.source.chapter, ev.source.section].filter(Boolean).join(" · ")}
              </p>
            )}
            {web && <p className="mt-1 text-sm text-ink-soft">{web.domain}</p>}
          </div>

          {ev && (
            <>
              <div>
                <div className="mb-1 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-ink-faint">Retrieved passage {loading && <Spinner className="size-3" />}</div>
                {detail?.before && <p className="mb-2 line-clamp-4 border-l-2 border-line pl-3 text-sm text-ink-faint">…{detail.before}</p>}
                <blockquote className="whitespace-pre-wrap rounded-lg bg-surface-2 p-3 font-display text-[15px] leading-relaxed">{ev.content}</blockquote>
                {detail?.after && <p className="mt-2 line-clamp-4 border-l-2 border-line pl-3 text-sm text-ink-faint">{detail.after}…</p>}
              </div>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-xl border border-line p-3 text-sm">
                <Stat label="Relevance" value={pct(ev.relevance)} />
                <Stat label="Authority" value={pct(ev.authority)} />
                <Stat label="Recency" value={pct(ev.recency)} />
                <Stat label="Personal fit" value={pct(ev.personalRelevance)} />
                <Stat label="Confidence" value={pct(ev.confidence)} />
                {detail?.license && <Stat label="License" value={detail.license} />}
              </dl>
            </>
          )}
          {web?.snippet && <p className="rounded-lg bg-surface-2 p-3 text-sm">{web.snippet}</p>}
          {url && (
            <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 break-all text-sm text-accent underline underline-offset-2">
              <ExternalLink className="size-3.5 shrink-0" /> {url}
            </a>
          )}
        </div>
      )}
    </Drawer>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-ink-faint">{label}</dt>
      <dd className="font-medium">{value}</dd>
    </div>
  );
}
