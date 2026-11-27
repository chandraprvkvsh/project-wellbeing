"use client";
import { Bug, ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import { Badge, Spinner } from "@/components/ui";
import { cn } from "@/lib/cn";
import { num } from "@/lib/format";
import type { RagDebug } from "@/shared/types";

/** Developer view: the full retrieval trace for one answer (toggle with Settings → Debug mode). */
export function DebugPanel({ debug, loading, missing }: { debug?: RagDebug | null; loading?: boolean; missing?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-xl border border-dashed border-line-strong bg-surface-2/50">
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-sm font-medium text-ink-soft hover:text-ink">
        {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />} <Bug className="size-3.5" /> RAG debug
      </button>
      {open && (
        <div className="space-y-4 border-t border-line px-3 py-3 text-xs">
          {loading && <Spinner />}
          {missing && !debug && <p className="text-ink-faint">No debug trace was recorded for this message (enable Debug mode before asking).</p>}
          {debug && <Body d={debug} />}
        </div>
      )}
    </div>
  );
}

function Body({ d }: { d: RagDebug }) {
  const comp = d.composition;
  return (
    <>
      <Section title="Query & intent">
        <p className="font-mono text-[12px]">{d.query}</p>
        <p className="mt-1 flex flex-wrap gap-1.5">
          <Badge tone="accent">{d.analysis.intent}</Badge>
          {d.analysis.domains.map((x) => <Badge key={x}>{x}</Badge>)}
          <Badge tone={d.analysis.useWeb ? "web" : "neutral"}>web: {String(d.analysis.useWeb)}</Badge>
          <Badge tone={d.analysis.useKnowledge ? "book" : "neutral"}>knowledge: {String(d.analysis.useKnowledge)}</Badge>
          <Badge tone={d.analysis.usePersonalContext ? "local" : "neutral"}>personal: {String(d.analysis.usePersonalContext)}</Badge>
        </p>
        <p className="mt-1 text-ink-faint">Routing ({Math.round(d.route.confidence * 100)}%): {d.route.reason}</p>
      </Section>
      {d.subqueries.length > 0 && (
        <Section title="Sub-questions">
          <ul className="list-inside list-disc">
            {d.subqueries.map((s, i) => (
              <li key={i}>{s.question} <span className="text-ink-faint">→ {s.targets.join(", ")}</span></li>
            ))}
          </ul>
        </Section>
      )}
      <Section title={`Candidates (${d.candidates.length})`}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] border-collapse text-left">
            <thead>
              <tr className="text-ink-faint">
                {["", "Type", "Title / snippet", "Vec", "Lex", "Fused", "Rerank", "Final"].map((h) => <th key={h} className="px-1.5 py-1 font-medium">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {d.candidates.map((c) => (
                <tr key={c.id} className={cn("border-t border-line align-top", c.selected ? "bg-accent-soft/60" : "opacity-70")}>
                  <td className="px-1.5 py-1">{c.selected ? "✓" : ""}</td>
                  <td className="px-1.5 py-1 whitespace-nowrap">{c.type}</td>
                  <td className="px-1.5 py-1"><div className="font-medium">{c.title}</div><div className="line-clamp-2 text-ink-faint">{c.snippet}</div>{c.dropReason && <div className="text-warn">dropped: {c.dropReason}</div>}</td>
                  <td className="px-1.5 py-1 tabular-nums">{num(c.vectorScore)}</td>
                  <td className="px-1.5 py-1 tabular-nums">{num(c.lexicalScore)}</td>
                  <td className="px-1.5 py-1 tabular-nums">{num(c.fusedScore)}</td>
                  <td className="px-1.5 py-1 tabular-nums">{num(c.rerankScore)}</td>
                  <td className="px-1.5 py-1 tabular-nums">{num(c.finalScore)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
      <Section title="Final context composition">
        <p>
          personal {comp.personalContext} · memories {comp.memories} · conversations {comp.conversations} · knowledge {comp.knowledge} · your documents {comp.userDocuments} · web {comp.web} · ≈{comp.approxTokens} tokens
        </p>
        <p className="text-ink-faint">Selected evidence ids: {d.selected.length}</p>
      </Section>
      {d.toolsCalled.length > 0 && (
        <Section title="Tools called">
          <ul className="space-y-0.5">
            {d.toolsCalled.map((t, i) => (
              <li key={i}><span className="font-mono">{t.name}</span> <span className="text-ink-faint">{t.status}{t.latencyMs != null ? ` · ${t.latencyMs} ms` : ""}{t.summary ? ` · ${t.summary}` : ""}</span></li>
            ))}
          </ul>
        </Section>
      )}
      {d.webSearches.length > 0 && (
        <Section title="Web searches">
          <ul className="space-y-1">
            {d.webSearches.map((w, i) => (
              <li key={i}>“{w.query}” <span className="text-ink-faint">→ {w.sources.map((s) => s.domain).join(", ") || "no sources"}</span></li>
            ))}
          </ul>
        </Section>
      )}
      <Section title="Latency (ms)">
        <p className="font-mono">{Object.entries(d.latencyMs).map(([k, v]) => `${k}=${v}`).join("  ")}</p>
      </Section>
    </>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h4 className="mb-1 font-medium uppercase tracking-wide text-ink-faint">{title}</h4>
      {children}
    </div>
  );
}
