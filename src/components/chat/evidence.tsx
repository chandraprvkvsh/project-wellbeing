"use client";
import { BookOpen, Brain, FileText, Globe, MessageSquare, Sparkles, User } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui";
import { cn } from "@/lib/cn";
import type { EvidenceItem, EvidenceType, WebSource } from "@/shared/types";

type Tone = "local" | "book" | "doc" | "web";
export interface EvidenceMeta {
  name: string;
  scope: "Your data" | "Knowledge" | "Your document" | "Web";
  tone: Tone;
  icon: ReactNode;
}

/** Local data vs external knowledge vs private documents vs web — each has its own colour and wording. */
export function evidenceMeta(type: EvidenceType): EvidenceMeta {
  const ic = "size-3.5";
  switch (type) {
    case "PERSONAL_CONTEXT":
      return { name: "Your life context", scope: "Your data", tone: "local", icon: <Sparkles className={ic} /> };
    case "MEMORY":
      return { name: "Memory", scope: "Your data", tone: "local", icon: <Brain className={ic} /> };
    case "CONVERSATION":
      return { name: "Past conversation", scope: "Your data", tone: "local", icon: <MessageSquare className={ic} /> };
    case "USER_MESSAGE":
      return { name: "You said", scope: "Your data", tone: "local", icon: <User className={ic} /> };
    case "BOOK":
      return { name: "Book", scope: "Knowledge", tone: "book", icon: <BookOpen className={ic} /> };
    case "RESEARCH":
      return { name: "Research", scope: "Knowledge", tone: "book", icon: <BookOpen className={ic} /> };
    case "USER_DOCUMENT":
      return { name: "Your document", scope: "Your document", tone: "doc", icon: <FileText className={ic} /> };
    case "WEB":
      return { name: "Web", scope: "Web", tone: "web", icon: <Globe className={ic} /> };
  }
}

export const toneBorder: Record<Tone, string> = {
  local: "border-l-local",
  book: "border-l-book",
  doc: "border-l-doc",
  web: "border-l-web",
};

export type CitationTarget = { label: string; evidence?: EvidenceItem; web?: WebSource };

export function resolveCitation(label: string, evidence: EvidenceItem[] | undefined, webSources: WebSource[] | undefined): CitationTarget | null {
  const ev = evidence?.find((e) => e.label === label);
  if (ev) return { label, evidence: ev };
  if (label[0] === "W") {
    // model-written [W#] labels refer to the sources its answer actually cites (not every page consulted)
    const cited = webSources?.filter((w) => w.cited) ?? [];
    const w = cited[Number(label.slice(1)) - 1];
    if (w) return { label, web: w };
  }
  return null;
}

function hostOf(url?: string | null): string | null {
  try {
    return url ? new URL(url).hostname.replace(/^www\./, "") : null;
  } catch {
    return null;
  }
}

export function evidenceTitle(e: EvidenceItem): string {
  if (e.source.title) return e.source.title;
  if (e.type === "WEB") return e.source.domain || hostOf(e.source.url) || "Web page";
  return evidenceMeta(e.type).name;
}

export function EvidenceCard({ item, onOpen }: { item: EvidenceItem; onOpen: () => void }) {
  const m = evidenceMeta(item.type);
  const sub = [item.source.author, item.source.chapter, item.source.section].filter(Boolean).join(" · ");
  return (
    <button onClick={onOpen} className={cn("w-full rounded-xl border border-line border-l-[3px] bg-surface p-3 text-left transition-colors hover:bg-surface-2", toneBorder[m.tone])}>
      <div className="flex items-center gap-1.5">
        <Badge tone={m.tone}>
          {m.icon}
          {m.name}
        </Badge>
        {item.source.visibility === "USER_PRIVATE" && <Badge tone="doc">Private</Badge>}
        {item.label && <span className="ml-auto font-mono text-[11px] text-ink-faint">[{item.label}]</span>}
      </div>
      <div className="mt-1.5 line-clamp-2 text-sm font-medium">{evidenceTitle(item)}</div>
      {sub && <div className="truncate text-xs text-ink-faint">{sub}</div>}
      <p className="mt-1 line-clamp-2 text-xs text-ink-soft">{item.content}</p>
      <div className="mt-2 flex items-center gap-2 text-[11px] text-ink-faint">
        <span>relevance</span>
        <span className="h-1 w-16 overflow-hidden rounded-full bg-surface-3">
          <span className="block h-full bg-ink-faint" style={{ width: `${Math.round(Math.max(0, Math.min(1, item.relevance)) * 100)}%` }} />
        </span>
        <span>{Math.round(item.relevance * 100)}%</span>
      </div>
    </button>
  );
}

export function WebCard({ source, label, onOpen }: { source: WebSource; label?: string; onOpen: () => void }) {
  return (
    <button onClick={onOpen} className={cn("w-full rounded-xl border border-line border-l-[3px] bg-surface p-3 text-left transition-colors hover:bg-surface-2", toneBorder.web)}>
      <div className="flex items-center gap-1.5">
        <Badge tone="web">
          <Globe className="size-3.5" /> Web
        </Badge>
        <span className="truncate text-xs text-ink-faint">{source.domain}</span>
        {label && <span className="ml-auto font-mono text-[11px] text-ink-faint">[{label}]</span>}
      </div>
      <div className="mt-1.5 line-clamp-2 break-words text-sm font-medium">{source.title || source.domain}</div>
      {source.snippet && <p className="mt-1 line-clamp-2 text-xs text-ink-soft">{source.snippet}</p>}
    </button>
  );
}
