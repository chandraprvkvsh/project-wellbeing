"use client";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import type { WhyThisAnswer } from "@/shared/types";

type Row = { label: string; detail: string };
function Group({ title, rows }: { title: string; rows: Row[] }) {
  if (!rows.length) return null;
  return (
    <div>
      <h4 className="text-xs font-medium uppercase tracking-wide text-ink-faint">{title}</h4>
      <ul className="mt-1 space-y-1">
        {rows.map((r, i) => (
          <li key={i} className="flex gap-2 text-sm">
            {r.label && <span className="mt-0.5 shrink-0 font-mono text-[11px] text-ink-faint">[{r.label}]</span>}
            <span className="text-ink-soft">{r.detail}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** “Why this answer?” — an evidence summary, never the model's private reasoning. */
export function WhyPanel({ why }: { why: WhyThisAnswer }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-xl border border-line bg-surface">
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-sm font-medium text-ink-soft hover:text-ink">
        {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />} Why I’m saying this
      </button>
      {open && (
        <div className="space-y-3 border-t border-line px-3 py-3">
          {why.summaryLines.length > 0 && (
            <div>
              <h4 className="text-xs font-medium uppercase tracking-wide text-ink-faint">Used</h4>
              <ul className="mt-1 list-inside list-disc text-sm text-ink-soft">
                {why.summaryLines.map((l, i) => (
                  <li key={i}>{l}</li>
                ))}
              </ul>
            </div>
          )}
          <Group title="Your life context" rows={why.personalContext} />
          <Group title="Memories" rows={why.memories} />
          <Group title="Past conversations" rows={why.conversations} />
          <Group title="Knowledge sources" rows={why.knowledge} />
          <Group title="Your documents" rows={why.userDocuments} />
          <Group title="Web research" rows={why.web} />
          {why.tools.length > 0 && (
            <div>
              <h4 className="text-xs font-medium uppercase tracking-wide text-ink-faint">Tools used</h4>
              <p className="mt-1 text-sm text-ink-soft">{why.tools.join(", ")}</p>
            </div>
          )}
          {why.considerations.length > 0 && (
            <div>
              <h4 className="text-xs font-medium uppercase tracking-wide text-ink-faint">Key considerations</h4>
              <ul className="mt-1 list-inside list-disc text-sm text-ink-soft">
                {why.considerations.map((l, i) => (
                  <li key={i}>{l}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
