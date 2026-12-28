"use client";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Copy, Loader2, Pencil, RefreshCw, ThumbsDown, ThumbsUp, WifiOff } from "lucide-react";
import dynamic from "next/dynamic";
import { memo, useEffect, useState } from "react";
import { EvidenceCard, WebCard, evidenceMeta, type CitationTarget } from "@/components/chat/evidence";
import { Markdown } from "@/components/chat/Markdown";
import { MemoryCandidates } from "@/components/chat/MemoryCandidates";
import { ResearchStepper } from "@/components/chat/ResearchStepper";
import { WhyPanel } from "@/components/chat/WhyPanel";
import { Badge, IconButton, Notice } from "@/components/ui";
import { api, ApiClientError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { isResearchTool, researchStepFromSummary } from "@/lib/research-steps";
import type { ChatStage, MessageDTO, RagDebug } from "@/shared/types";

const DebugPanel = dynamic(() => import("@/components/chat/DebugPanel").then((m) => m.DebugPanel), { ssr: false });

export interface UIMessage extends MessageDTO {
  live?: { stage?: ChatStage; text?: string; evidenceCount?: number };
  warnings?: string[];
  /** The stream dropped after some text arrived; the partial answer is saved on the server. */
  connectionLost?: boolean;
}

export const AI_DOWN = "AI service unavailable. Your local conversations and data are safe.";

const DEGRADED_TEXT: Record<string, string> = {
  memory_save_failed: "Your original message is saved, but extracting long-term memories failed. You can retry through Build My Life Context.",
  web_search_failed: "Web search was unavailable, so this answer uses your local knowledge only.",
  rag_failed: "Knowledge search was unavailable for this answer.",
  embedding_failed: "Semantic search was unavailable; keyword search was used instead.",
  memory_failed: "Memory retrieval was unavailable for this answer.",
  context_failed: "Life-context retrieval was unavailable for this answer.",
};

const TOOL_DONE: Record<string, string> = {
  search_knowledge: "Searched the knowledge base",
  search_memories: "Checked your memories",
  search_conversations: "Looked through past conversations",
  search_web: "Searched the web",
  web_search: "Searched the web",
  research_web: "Researched the web",
  get_life_context: "Read your life context",
  get_goal: "Checked your goals",
  get_recent_events: "Reviewed recent events",
  save_memory: "Proposed a memory",
  update_context: "Proposed a context update",
  retrieve_source: "Opened a source",
  calculate: "Calculated",
  date_time: "Checked the date",
  future_planning: "Planned ahead",
};
const TOOL_RUN: Record<string, string> = {
  search_knowledge: "Searching the knowledge base…",
  search_memories: "Searching your memories…",
  search_conversations: "Searching past conversations…",
  search_web: "Searching the web…",
  web_search: "Searching the web…",
  research_web: "Researching the web…",
  get_life_context: "Reading your life context…",
  get_goal: "Checking your goals…",
  get_recent_events: "Reviewing recent events…",
};

const STAGE_TEXT: Record<ChatStage, string> = {
  analyzing: "Understanding your question…",
  retrieving: "Searching your memory and knowledge…",
  reranking: "Ranking the most relevant sources…",
  researching: "Searching the web…",
  generating: "Thinking it through…",
  saving: "Saving…",
};

export function statusText(m: UIMessage): string {
  const running = m.metadata.toolActivity?.filter((t) => t.status === "running") ?? [];
  if (running.length) return running[0].summary || TOOL_RUN[running[0].name] || `Using ${running[0].name}…`;
  if (m.live?.text) return m.live.text;
  if (m.content) return "Writing…";
  if (m.live?.evidenceCount && m.live.stage !== "generating") return `Reading ${m.live.evidenceCount} source${m.live.evidenceCount === 1 ? "" : "s"}…`;
  return m.live?.stage ? STAGE_TEXT[m.live.stage] : "Thinking it through…";
}

interface MessageItemProps {
  m: UIMessage;
  isLast: boolean;
  /** last user message — can be edited and re-sent */
  isLastUser: boolean;
  busy: boolean;
  showSources: boolean;
  debugEnabled: boolean;
  debugData?: RagDebug;
  onCite: (t: CitationTarget, messageId: string) => void;
  onRegenerate: () => void;
  onFeedback: (m: UIMessage, rating: "up" | "down") => void;
  onEdit: (text: string) => void;
  onReload: () => void;
  onContinue: () => void;
}

function MessageItemImpl({ m, isLast, isLastUser, busy, showSources, debugEnabled, debugData, onCite, onRegenerate, onFeedback, onEdit, onReload, onContinue }: MessageItemProps) {
  const [copied, setCopied] = useState(false);
  if (m.role === "user") {
    return (
      <div className="group/user flex items-start justify-end gap-1.5">
        {isLastUser && !busy && (
          <IconButton label="Edit and resend" className="mt-1 opacity-0 transition-opacity focus-visible:opacity-100 group-hover/user:opacity-100 max-lg:opacity-100" onClick={() => onEdit(m.content)}>
            <Pencil className="size-3.5" />
          </IconButton>
        )}
        <div className="max-w-[88%] whitespace-pre-wrap break-words rounded-[14px] rounded-br-[4px] border border-accent/30 bg-accent-soft px-4 py-2.5 text-[15px] sm:max-w-[80%]">{m.content}</div>
      </div>
    );
  }

  const streaming = m.status === "streaming";
  const errored = (m.status === "error" || !!m.metadata.error) && !m.connectionLost;
  const evidence = m.metadata.evidence ?? [];
  const web = m.metadata.webSources ?? [];
  const tools = m.metadata.toolActivity ?? [];
  const warnings = [...(m.warnings ?? []), ...(m.metadata.degraded ?? []).map((c) => DEGRADED_TEXT[c] ?? c)];
  const errMsg = m.metadata.error ? (m.metadata.error.code === "ai_unavailable" ? AI_DOWN : m.metadata.error.message) : AI_DOWN;

  return (
    <div className="group/msg rounded-[14px] rounded-bl-[4px] border border-line bg-surface px-4 py-4 shadow-sm sm:px-5" data-testid="assistant-message">
      {streaming && (
        <div className="mb-2 flex items-center gap-2 text-sm text-ink-faint" role="status" aria-live="polite">
          <Loader2 className="size-3.5 animate-spin" aria-hidden /> <span>{statusText(m)}</span>
        </div>
      )}
      {streaming && (() => {
        const r = tools.find((t) => t.status === "running" && isResearchTool(t.name));
        if (!r) return null;
        const step = researchStepFromSummary(r.summary);
        return <ResearchStepper step={Math.max(0, step)} detail={r.summary} />;
      })()}
      {tools.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {tools.map((t) => (
            <Badge key={t.id} tone={t.status === "error" ? "danger" : t.status === "running" ? "accent" : "neutral"} title={t.summary}>
              {t.status === "running" ? <Loader2 className="size-3 animate-spin" /> : t.status === "ok" ? <Check className="size-3" /> : <AlertTriangle className="size-3" />}
              {TOOL_DONE[t.name] ?? t.name}
              {t.latencyMs != null && t.status !== "running" ? ` · ${t.latencyMs} ms` : ""}
            </Badge>
          ))}
        </div>
      )}
      {(m.content || streaming) && <Markdown content={m.content} evidence={evidence} webSources={web} onCite={(t) => onCite(t, m.id)} streaming={streaming && !!m.content} />}
      {m.status === "cancelled" && <p className="mt-2 text-xs text-ink-faint">Stopped.</p>}
      {!streaming && m.metadata.truncated && (
        <Notice tone="info" className="mt-3" data-testid="truncated-notice">
          <div className="font-medium">This answer was cut off at the model’s length limit.</div>
          {isLast && (
            <button onClick={onContinue} disabled={busy} className="mt-1 inline-flex items-center gap-1 text-xs font-semibold underline underline-offset-2 disabled:opacity-50">
              Continue
            </button>
          )}
        </Notice>
      )}
      {m.connectionLost ? (
        <Notice tone="warn" className="mt-3">
          <div className="flex items-center gap-1.5 font-medium"><WifiOff className="size-4" /> Connection lost — the answer so far is saved.</div>
          <p className="mt-0.5 text-xs opacity-90">Nothing was lost on this machine. You can reload what was saved, or ask again.</p>
          <div className="mt-1.5 flex gap-3 text-xs">
            <button onClick={onReload} className="inline-flex items-center gap-1 underline underline-offset-2"><RefreshCw className="size-3" /> Reload saved answer</button>
            <button onClick={onRegenerate} disabled={busy} className="inline-flex items-center gap-1 underline underline-offset-2 disabled:opacity-50">Regenerate</button>
          </div>
        </Notice>
      ) : (
        errored && (
          <Notice tone="danger" className="mt-3">
            <div className="font-medium">{errMsg}</div>
            <p className="mt-0.5 text-xs opacity-90">Your conversation and data are safe.{["ai_unavailable", "network"].includes(m.metadata.error?.code ?? "") ? " Check your connection or API key, then try again." : ["internal", "http_error"].includes(m.metadata.error?.code ?? "") ? " Trying again usually works." : ""}</p>
            <button onClick={onRegenerate} disabled={busy} className="mt-1 inline-flex items-center gap-1 text-xs underline underline-offset-2 disabled:opacity-50">
              <RefreshCw className="size-3" /> Try again
            </button>
          </Notice>
        )
      )}
      {warnings.length > 0 && (
        <div className="mt-3 space-y-1.5">
          {warnings.map((w, i) => (
            <Notice key={i} tone="warn">{w}</Notice>
          ))}
        </div>
      )}

      {!streaming && (
        <div className="mt-3 space-y-2">
          {showSources && (evidence.length > 0 || web.length > 0) && <SourcesSection m={m} onCite={(t) => onCite(t, m.id)} />}
          {m.metadata.why && <WhyPanel why={m.metadata.why} />}
          {m.metadata.memoryCandidates && m.metadata.memoryCandidates.length > 0 && <MemoryCandidates candidates={m.metadata.memoryCandidates} />}
          {debugEnabled && <DebugLoader id={m.id} debug={debugData} />}
          {(m.content || m.status === "cancelled") && (
            <div className="flex items-center gap-0.5 text-ink-faint">
              {m.content && (
                <IconButton
                  label={copied ? "Copied" : "Copy answer"}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(m.content);
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    } catch {
                      /* clipboard unavailable */
                    }
                  }}
                >
                  {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                </IconButton>
              )}
              {isLast && (
                <IconButton label="Regenerate response" onClick={onRegenerate} disabled={busy}>
                  <RefreshCw className="size-4" />
                </IconButton>
              )}
              {m.content && (
                <>
                  <IconButton label="Good answer" aria-pressed={m.feedback === "up"} onClick={() => onFeedback(m, "up")} className={cn(m.feedback === "up" && "text-accent")}>
                    <ThumbsUp className={cn("size-4", m.feedback === "up" && "fill-current")} />
                  </IconButton>
                  <IconButton label="Not helpful" aria-pressed={m.feedback === "down"} onClick={() => onFeedback(m, "down")} className={cn(m.feedback === "down" && "text-danger")}>
                    <ThumbsDown className={cn("size-4", m.feedback === "down" && "fill-current")} />
                  </IconButton>
                </>
              )}
              {m.metadata.model && <span className="ml-2 text-[11px]">{m.metadata.model}</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export const MessageItem = memo(MessageItemImpl);

function SourcesSection({ m, onCite }: { m: UIMessage; onCite: (t: CitationTarget) => void }) {
  const [open, setOpen] = useState(false);
  const evidence = m.metadata.evidence ?? [];
  const webAll = m.metadata.webSources ?? [];
  // web: fused WEB evidence first, then other cited sources; if nothing was cited, show a few consulted pages
  const evUrls = new Set(evidence.filter((e) => e.type === "WEB").map((e) => e.source.url).filter(Boolean));
  const citedWeb = webAll.filter((w) => w.cited && !evUrls.has(w.url));
  const hasWebEvidence = evidence.some((e) => e.type === "WEB");
  const web = hasWebEvidence || citedWeb.length ? citedWeb : webAll.slice(0, 8);
  const labels = new Set((m.content.match(/\[([PMCKUW]\d+)/g) ?? []).map((x) => x.slice(1)));
  const ordered = [...evidence].sort((a, b) => Number(labels.has(b.label)) - Number(labels.has(a.label)) || b.relevance - a.relevance);
  const count = (scope: string) => ordered.filter((e) => evidenceMeta(e.type).scope === scope).length;
  const parts = [
    count("Your data") && `${count("Your data")} from your data`,
    count("Knowledge") && `${count("Knowledge")} knowledge`,
    count("Your document") && `${count("Your document")} your documents`,
    (web.length + ordered.filter((e) => e.type === "WEB").length) > 0 && `${web.length + ordered.filter((e) => e.type === "WEB").length} web`,
  ].filter(Boolean);

  const groups: Array<[string, React.ReactNode[]]> = [
    ["From your data", ordered.filter((e) => evidenceMeta(e.type).scope === "Your data").map((e) => <EvidenceCard key={e.id} item={e} onOpen={() => onCite({ label: e.label, evidence: e })} />)],
    ["Knowledge base", ordered.filter((e) => evidenceMeta(e.type).scope === "Knowledge").map((e) => <EvidenceCard key={e.id} item={e} onOpen={() => onCite({ label: e.label, evidence: e })} />)],
    ["Your documents (private)", ordered.filter((e) => evidenceMeta(e.type).scope === "Your document").map((e) => <EvidenceCard key={e.id} item={e} onOpen={() => onCite({ label: e.label, evidence: e })} />)],
    ["From the web", [...ordered.filter((e) => e.type === "WEB").map((e) => <EvidenceCard key={e.id} item={e} onOpen={() => onCite({ label: e.label, evidence: e })} />), ...web.map((w) => <WebCard key={`web-${w.url}`} source={w} onOpen={() => onCite({ label: "web", web: w })} />)]],
  ];

  return (
    <div className="rounded-xl border border-line bg-surface-2/50">
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-sm font-medium text-ink-soft hover:text-ink">
        {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />} Sources
        <span className="font-normal text-ink-faint">· {parts.join(" · ")}</span>
      </button>
      {open && (
        <div className="space-y-3 border-t border-line p-3">
          {groups.map(([title, cards]) =>
            cards.length ? (
              <div key={title}>
                <h4 className="mb-1.5 text-xs font-medium uppercase tracking-wide text-ink-faint">{title}</h4>
                <div className="grid gap-2 sm:grid-cols-2">{cards}</div>
              </div>
            ) : null,
          )}
        </div>
      )}
    </div>
  );
}

function DebugLoader({ id, debug }: { id: string; debug?: RagDebug }) {
  const [data, setData] = useState<RagDebug | null>(debug ?? null);
  const [missing, setMissing] = useState(false);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (debug) setData(debug);
  }, [debug]);
  useEffect(() => {
    if (data || id.startsWith("tmp-")) return;
    let off = false;
    setLoading(true);
    api
      .get<RagDebug>(`/api/messages/${id}/debug`)
      .then((d) => !off && setData(d))
      .catch((e) => !off && e instanceof ApiClientError && e.status === 404 && setMissing(true))
      .finally(() => !off && setLoading(false));
    return () => {
      off = true;
    };
  }, [id, data]);
  return <DebugPanel debug={data} loading={loading} missing={missing} />;
}
