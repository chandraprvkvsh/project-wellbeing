"use client";
import { Search } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, Notice, inputCls } from "@/components/ui";
import { api, errorMessage, qs } from "@/lib/api";
import { cn } from "@/lib/cn";
import { num } from "@/lib/format";
import type { KnowledgeSearchResponse } from "@/shared/api";
import type { KnowledgeSearchHit } from "@/shared/types";

/** Search the whole library the way the advisor does (hybrid semantic + keyword), with the score breakdown. */
export function KnowledgeSearch() {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<KnowledgeSearchHit[] | null>(null);
  const [ms, setMs] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rerank, setRerank] = useState(true);
  const [open, setOpen] = useState<string | null>(null);

  const search = async () => {
    if (q.trim().length < 2) return;
    setLoading(true);
    setError(null);
    try {
      const r = await api.get<KnowledgeSearchResponse>(`/api/knowledge/search${qs({ q: q.trim(), limit: 12, rerank })}`);
      setHits(r.hits);
      setMs(r.latencyMs);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };
  return (
    <Card className="p-4">
      <form onSubmit={(e) => { e.preventDefault(); search(); }} className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-52 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-ink-faint" aria-hidden />
          <input aria-label="Search the knowledge base" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search the knowledge base — hybrid semantic + keyword" className={cn(inputCls, "pl-8")} />
        </div>
        <label className="flex items-center gap-1.5 text-xs text-ink-soft"><input type="checkbox" checked={rerank} onChange={(e) => setRerank(e.target.checked)} /> Rerank</label>
        <Button type="submit" variant="primary" loading={loading} disabled={q.trim().length < 2}>Search</Button>
      </form>
      {error && <Notice tone="danger" className="mt-3">{error}</Notice>}
      {hits && (
        <div className="mt-3">
          <p className="mb-2 text-xs text-ink-faint">{hits.length} results · {ms} ms</p>
          {hits.length === 0 && <p className="text-sm text-ink-soft">No matching passages. (With an empty library there is nothing to find yet.)</p>}
          <ul className="space-y-2">
            {hits.map((h) => (
              <li key={h.chunkId} className="rounded-xl border border-line p-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-sm font-medium">{h.title}</span>
                  {h.visibility === "USER_PRIVATE" && <Badge tone="doc">Private</Badge>}
                  <span className="text-xs text-ink-faint">{[h.author, h.chapter, h.section].filter(Boolean).join(" · ")}</span>
                </div>
                <p className={cn("mt-1 text-sm text-ink-soft", open !== h.chunkId && "line-clamp-3")}>{h.content}</p>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 text-[11px] tabular-nums text-ink-faint">
                  <span>score {num(h.score)}</span><span>vector {num(h.vectorScore)}</span><span>lexical {num(h.lexicalScore)}</span><span>rerank {num(h.rerankScore)}</span>
                  <button className="ml-auto text-accent underline underline-offset-2" onClick={() => setOpen(open === h.chunkId ? null : h.chunkId)}>{open === h.chunkId ? "less" : "more"}</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
