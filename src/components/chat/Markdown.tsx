"use client";
import { Check, Copy } from "lucide-react";
import { memo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { evidenceMeta, resolveCitation, type CitationTarget } from "@/components/chat/evidence";
import { CITE_HREF_PREFIX, labelKind, linkifyCitations } from "@/lib/citations";
import { cn } from "@/lib/cn";
import type { EvidenceItem, WebSource } from "@/shared/types";

function CodeBlock({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  return (
    <div className="group relative my-4 overflow-hidden rounded-xl border border-line bg-surface-2">
      <button
        aria-label="Copy code"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(ref.current?.textContent ?? "");
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          } catch {
            /* clipboard unavailable */
          }
        }}
        className="absolute right-2 top-2 rounded-md bg-surface p-1.5 text-ink-soft opacity-0 shadow-sm transition-opacity hover:text-ink focus:opacity-100 group-hover:opacity-100"
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </button>
      <pre ref={ref} className="overflow-x-auto p-4 font-mono text-[13px] leading-relaxed">
        {children}
      </pre>
    </div>
  );
}

const chipTone: Record<string, string> = {
  personal: "bg-local-soft text-local",
  memory: "bg-local-soft text-local",
  conversation: "bg-local-soft text-local",
  knowledge: "bg-book-soft text-book",
  document: "bg-doc-soft text-doc",
  web: "bg-web-soft text-web",
};

function previewOf(target: CitationTarget | null): { kind: string; title: string; by?: string; snippet?: string } | null {
  if (!target) return null;
  if (target.evidence) {
    const e = target.evidence;
    const by = [e.source.author, e.source.chapter ?? e.source.section].filter(Boolean).join(" · ");
    return { kind: evidenceMeta(e.type).name, title: e.source.title, by: by || undefined, snippet: e.content.replace(/\s+/g, " ").trim().slice(0, 220) };
  }
  if (target.web) return { kind: "Web", title: target.web.title, by: target.web.domain, snippet: target.web.snippet?.replace(/\s+/g, " ").trim().slice(0, 220) };
  return null;
}

function CitationChip({ label, target, onCite }: { label: string; target: CitationTarget | null; onCite: (t: CitationTarget) => void }) {
  const tone = chipTone[labelKind(label)];
  const pv = previewOf(target);
  return (
    <span className="group/cite relative inline-block align-baseline">
      <button
        type="button"
        aria-label={pv ? `Source ${label}: ${pv.title}` : `Source ${label} (not available)`}
        disabled={!target}
        onClick={() => target && onCite(target)}
        className={cn("mx-0.5 inline-flex h-[1.35em] min-w-[1.7em] -translate-y-px items-center justify-center rounded-md px-1 align-baseline font-sans text-[0.68em] font-semibold tabular-nums", tone, target ? "cursor-pointer hover:brightness-95" : "cursor-default opacity-50")}
      >
        {label}
      </button>
      {pv && (
        <span role="tooltip" className="pointer-events-none invisible absolute bottom-full left-1/2 z-30 mb-1.5 w-72 max-w-[78vw] -translate-x-1/2 rounded-xl border border-line-strong bg-surface p-3 text-left font-sans text-xs font-normal not-italic leading-snug text-ink opacity-0 shadow-lg transition-opacity duration-100 group-focus-within/cite:visible group-focus-within/cite:opacity-100 group-hover/cite:visible group-hover/cite:opacity-100">
          <span className="block text-[10px] font-semibold uppercase tracking-wide text-ink-faint">{pv.kind}</span>
          <span className="mt-0.5 block text-[13px] font-medium">{pv.title}</span>
          {pv.by && <span className="block text-ink-faint">{pv.by}</span>}
          {pv.snippet && <span className="mt-1.5 block text-ink-soft">“{pv.snippet}{pv.snippet.length >= 220 ? "…" : ""}”</span>}
          <span className="mt-1.5 block text-[11px] text-accent">Click to open the full passage</span>
        </span>
      )}
    </span>
  );
}

function MarkdownImpl({ content, evidence, webSources, onCite, streaming }: { content: string; evidence?: EvidenceItem[]; webSources?: WebSource[]; onCite: (t: CitationTarget) => void; streaming?: boolean }) {
  const components: Components = {
    a({ href, children }) {
      if (href?.startsWith(CITE_HREF_PREFIX)) {
        const label = href.slice(CITE_HREF_PREFIX.length);
        return <CitationChip label={label} target={resolveCitation(label, evidence, webSources)} onCite={onCite} />;
      }
      return (
        <a href={href} target="_blank" rel="noopener noreferrer nofollow">
          {children}
        </a>
      );
    },
    pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
    table: ({ children }) => (
      <div className="my-4 overflow-x-auto">
        <table>{children}</table>
      </div>
    ),
  };
  return (
    <div className={cn("answer", streaming && "cursor-blink")}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={components}
        // images are never rendered: an injected `![](https://evil/?q=<private data>)` would leak context on load
        disallowedElements={["img"]}
        // no raw HTML is ever rendered; only http(s)/mailto links and our own cite: links are kept
        urlTransform={(url) => (url.startsWith(CITE_HREF_PREFIX) || /^(https?:|mailto:)/i.test(url) ? url : "")}
      >
        {linkifyCitations(content)}
      </ReactMarkdown>
    </div>
  );
}

export const Markdown = memo(MarkdownImpl);
