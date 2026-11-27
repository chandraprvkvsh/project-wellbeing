"use client";
import { ArrowDown, FileUp, PanelRightOpen, Star } from "lucide-react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { PageHeader } from "@/components/AppShell";
import { Composer, type Toggles } from "@/components/chat/Composer";
import { EditableTitle } from "@/components/chat/EditableTitle";
import type { CitationTarget } from "@/components/chat/evidence";
import { HomeScreen } from "@/components/chat/HomeScreen";
import { MessageItem, type UIMessage } from "@/components/chat/MessageItem";
import { Button, Drawer, EmptyState, IconButton, Modal, Notice, SkeletonList } from "@/components/ui";
import { api, ApiClientError, errorMessage } from "@/lib/api";
import { clearDraft, loadDraft, pruneDrafts, saveDraft } from "@/lib/drafts";
import { newClientId, pickClientId } from "@/lib/ids";
import { showJumpPill, updateStick, type StickState } from "@/lib/scroll";
import { streamChat } from "@/lib/sse";
import type { GetConversationResponse } from "@/shared/api";
import { CONTEXT_DOC_SLUGS, DOMAIN_DOCS, type ChatStreamEvent, type ContextDocSlug, type RagDebug } from "@/shared/types";

// heavy / rarely-open pieces load on demand
const LifeContextPanel = dynamic(() => import("@/components/chat/LifeContextPanel").then((m) => m.LifeContextPanel), { ssr: false });
const SourceDrawer = dynamic(() => import("@/components/chat/SourceDrawer").then((m) => m.SourceDrawer), { ssr: false });

const UPLOAD_EXTS = [".pdf", ".txt", ".md", ".markdown", ".docx", ".html", ".htm", ".epub"];
const MAX_UPLOAD_MB = 25;

let tmpCounter = 0;
const tmpId = (p: string) => `tmp-${p}-${Date.now()}-${++tmpCounter}`;
const isTmp = (id: string) => id.startsWith("tmp-");

/** Cheap signature of a conversation's saved state, used to notice changes made in another tab / after a dropped stream. */
function signature(ms: Array<{ id: string; content: string; status: string }>): string {
  const real = ms.filter((m) => !isTmp(m.id));
  const last = real[real.length - 1];
  return `${real.length}:${last?.id ?? ""}:${last?.content.length ?? 0}:${last?.status ?? ""}`;
}

export function ChatView({ conversationId }: { conversationId?: string }) {
  const { settings, refreshConversations, patchConversationLocal, toast, online, refreshStatus } = useApp();
  const router = useRouter();
  const [convId, setConvId] = useState<string | undefined>(conversationId);
  const convIdRef = useRef<string | undefined>(conversationId);
  const [title, setTitle] = useState("New chat");
  const [starred, setStarred] = useState(false);
  const [messages, setMessages] = useState<UIMessage[]>([]);
  const messagesRef = useRef<UIMessage[]>([]);
  messagesRef.current = messages;
  const [loading, setLoading] = useState(!!conversationId);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [input, setInput] = useState("");
  const [overrides, setOverrides] = useState<Partial<Toggles>>({});
  const [citation, setCitation] = useState<{ target: CitationTarget; messageId: string } | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelDrawer, setPanelDrawer] = useState(false);
  const [debugMap, setDebugMap] = useState<Record<string, RagDebug>>({});
  const [ctxRefresh, setCtxRefresh] = useState(0);
  const [usedDomains, setUsedDomains] = useState<ContextDocSlug[]>([]);
  const [jump, setJump] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [dropFile, setDropFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const ctlRef = useRef<AbortController | null>(null);
  const asstIdRef = useRef<string | undefined>(undefined);
  const userTmpRef = useRef<string | undefined>(undefined);
  const gotEvents = useRef(false);
  const gotMeta = useRef(false);
  const inFlight = useRef(false);
  /** the last send that failed before the server acknowledged it — retrying the same text reuses its id */
  const failedSend = useRef<{ text: string; id: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef<StickState>({ stick: true, lastTop: 0 });
  const dragDepth = useRef(0);
  const lastSig = useRef("");

  const toggles: Toggles = {
    web: overrides.web ?? settings?.webSearchEnabled ?? true,
    rag: overrides.rag ?? settings?.ragEnabled ?? true,
    personalContext: overrides.personalContext ?? settings?.personalContextEnabled ?? true,
  };

  // restore the context-panel preference (desktop) after mount to avoid a hydration mismatch
  useEffect(() => {
    try {
      const v = localStorage.getItem("pw-ctx-panel");
      setPanelOpen(v === null ? window.innerWidth >= 1536 : v === "1");
    } catch {
      /* ignore */
    }
    pruneDrafts();
  }, []);
  const togglePanel = () => {
    if (window.matchMedia("(min-width: 1280px)").matches) {
      setPanelOpen((o) => {
        try {
          localStorage.setItem("pw-ctx-panel", o ? "0" : "1");
        } catch {
          /* ignore */
        }
        return !o;
      });
    } else setPanelDrawer(true);
  };

  // ---- drafts: what you typed survives refreshes and navigation ----------------------------------
  useEffect(() => {
    setInput(loadDraft(conversationId));
  }, [conversationId]);
  useEffect(() => {
    const t = setTimeout(() => saveDraft(convIdRef.current ?? conversationId, input), 350);
    return () => clearTimeout(t);
  }, [input, conversationId]);

  // ---- load an existing conversation --------------------------------------------------------
  useEffect(() => {
    if (!conversationId) return;
    let off = false;
    api
      .get<GetConversationResponse>(`/api/conversations/${conversationId}`)
      .then((r) => {
        if (off) return;
        setTitle(r.conversation.title);
        setStarred(r.conversation.starred);
        setMessages(r.messages.map((m) => ({ ...m })));
        lastSig.current = signature(r.messages);
        setLoading(false);
      })
      .catch((e) => {
        if (off) return;
        setLoadError(e instanceof ApiClientError && e.status === 404 ? "This conversation no longer exists." : errorMessage(e));
        setLoading(false);
      });
    return () => {
      off = true;
    };
  }, [conversationId]);

  useEffect(() => {
    document.title = convId && title !== "New chat" ? `${title} · Project Wellbeing` : "Project Wellbeing";
    return () => {
      document.title = "Project Wellbeing";
    };
  }, [title, convId]);

  // ---- "New chat" from the sidebar while already on "/" ------------------------------------
  useEffect(() => {
    if (conversationId) return;
    const reset = () => {
      ctlRef.current?.abort();
      convIdRef.current = undefined;
      setConvId(undefined);
      setMessages([]);
      setTitle("New chat");
      setStarred(false);
      setStreaming(false);
      setInput(loadDraft(undefined));
      setUsedDomains([]);
      setLoadError(null);
    };
    window.addEventListener("pw:new-chat", reset);
    return () => window.removeEventListener("pw:new-chat", reset);
  }, [conversationId]);

  useEffect(() => () => ctlRef.current?.abort(), []);

  // ---- scroll anchoring: follow the stream only while the reader is at the bottom ------------
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current.stick) el.scrollTop = el.scrollHeight;
  }, [messages]);
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = updateStick(stickRef.current, el);
    const j = showJumpPill(el, stickRef.current.stick);
    setJump((prev) => (prev === j ? prev : j));
  };
  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = { stick: true, lastTop: el.scrollHeight };
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: el.scrollHeight, behavior: reduce ? "auto" : "smooth" });
    setJump(false);
  };

  // ---- re-sync with what's saved on the server (dropped stream, or another tab sent something) ---
  const syncFromServer = useCallback(async (force = false) => {
    const id = convIdRef.current;
    if (!id) return false;
    try {
      const r = await api.get<GetConversationResponse>(`/api/conversations/${id}`);
      const sig = signature(r.messages);
      if (!force && sig === lastSig.current) return false;
      lastSig.current = sig;
      setMessages(r.messages.map((m) => ({ ...m })));
      setTitle(r.conversation.title);
      setStarred(r.conversation.starred);
      return true;
    } catch {
      return false;
    }
  }, []);
  useEffect(() => {
    const onFocus = () => {
      if (document.visibilityState === "visible" && !ctlRef.current && convIdRef.current) void syncFromServer();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [syncFromServer]);

  // ---- stream handling ----------------------------------------------------------------------
  const patchAsst = useCallback((fn: (m: UIMessage) => UIMessage) => {
    const id = asstIdRef.current;
    if (!id) return;
    setMessages((ms) => ms.map((m) => (m.id === id ? fn(m) : m)));
  }, []);

  const applyEvent = useCallback(
    (ev: ChatStreamEvent) => {
      gotEvents.current = true;
      switch (ev.type) {
        case "meta": {
          gotMeta.current = true;
          failedSend.current = null;
          const prevAsst = asstIdRef.current;
          const prevUser = userTmpRef.current;
          convIdRef.current = ev.conversationId;
          setConvId(ev.conversationId);
          asstIdRef.current = ev.assistantMessageId;
          setMessages((ms) => ms.map((m) => (m.id === prevAsst ? { ...m, id: ev.assistantMessageId, conversationId: ev.conversationId } : m.id === prevUser ? { ...m, id: ev.userMessageId, conversationId: ev.conversationId } : m)));
          if (window.location.pathname !== `/c/${ev.conversationId}`) window.history.replaceState(null, "", `/c/${ev.conversationId}`);
          clearDraft(undefined);
          refreshConversations();
          break;
        }
        case "status":
          patchAsst((m) => ({ ...m, live: { ...m.live, stage: ev.stage, text: ev.detail } }));
          break;
        case "analysis": {
          const slugs = new Set<ContextDocSlug>();
          ev.analysis.domains.forEach((d) => DOMAIN_DOCS[d]?.slice(0, 3).forEach((s) => slugs.add(s)));
          if (ev.analysis.usePersonalContext) setUsedDomains([...slugs]);
          else setUsedDomains([]);
          patchAsst((m) => ({ ...m, metadata: { ...m.metadata, analysis: { intent: ev.analysis.intent, domains: ev.analysis.domains, useKnowledge: ev.analysis.useKnowledge, useWeb: ev.analysis.useWeb, usePersonalContext: ev.analysis.usePersonalContext } } }));
          break;
        }
        case "evidence": {
          const used = new Set<ContextDocSlug>();
          ev.items.forEach((i) => i.source.contextSlug && used.add(i.source.contextSlug));
          if (used.size) setUsedDomains([...used]);
          patchAsst((m) => ({ ...m, live: { ...m.live, evidenceCount: ev.items.length }, metadata: { ...m.metadata, evidence: ev.items } }));
          break;
        }
        case "tool":
          patchAsst((m) => {
            const list = [...(m.metadata.toolActivity ?? [])];
            const i = list.findIndex((t) => t.id === ev.tool.id);
            if (i >= 0) list[i] = { ...list[i], ...ev.tool };
            else list.push(ev.tool);
            return { ...m, metadata: { ...m.metadata, toolActivity: list } };
          });
          break;
        case "web_source":
          patchAsst((m) => {
            const list = [...(m.metadata.webSources ?? [])];
            const i = list.findIndex((w) => w.url === ev.source.url);
            if (i >= 0) list[i] = { ...list[i], ...ev.source };
            else list.push(ev.source);
            return { ...m, metadata: { ...m.metadata, webSources: list } };
          });
          break;
        case "delta":
          patchAsst((m) => ({ ...m, content: m.content + ev.text }));
          break;
        case "title":
          setTitle(ev.title);
          if (convIdRef.current) patchConversationLocal(convIdRef.current, { title: ev.title });
          refreshConversations();
          break;
        case "why":
          patchAsst((m) => ({ ...m, metadata: { ...m.metadata, why: ev.why } }));
          break;
        case "memory_candidates":
          patchAsst((m) => ({ ...m, metadata: { ...m.metadata, memoryCandidates: ev.candidates } }));
          refreshStatus();
          break;
        case "warning":
          patchAsst((m) => ({ ...m, warnings: [...(m.warnings ?? []), ev.message] }));
          break;
        case "debug":
          if (asstIdRef.current) setDebugMap((d) => ({ ...d, [asstIdRef.current as string]: ev.debug }));
          break;
        case "done":
          patchAsst((m) => ({ ...m, ...ev.message, live: undefined, warnings: m.warnings, metadata: { ...m.metadata, ...ev.message.metadata } }));
          break;
        case "error":
          patchAsst((m) => ({ ...m, status: "error", live: undefined, metadata: { ...m.metadata, error: { code: ev.code, message: ev.message } } }));
          break;
      }
    },
    [patchAsst, refreshConversations, patchConversationLocal, refreshStatus],
  );

  const run = useCallback(
    async (message: string, regenerate: boolean) => {
      if (streaming || inFlight.current) return; // a double-click must not send twice
      inFlight.current = true;
      const clientMessageId = regenerate ? undefined : pickClientId(failedSend.current, message);
      stickRef.current = { stick: true, lastTop: 0 };
      gotEvents.current = false;
      gotMeta.current = false;
      const asstTmp = tmpId("a");
      asstIdRef.current = asstTmp;
      const now = new Date().toISOString();
      const cid = convIdRef.current ?? "";
      setMessages((ms) => {
        let next = ms;
        if (regenerate) {
          const last = ms[ms.length - 1];
          if (last?.role === "assistant") next = ms.slice(0, -1);
        } else {
          const ut = tmpId("u");
          userTmpRef.current = ut;
          next = [...ms, { id: ut, conversationId: cid, role: "user", content: message, status: "complete", createdAt: now, metadata: {} }];
        }
        return [...next, { id: asstTmp, conversationId: cid, role: "assistant", content: "", status: "streaming", createdAt: now, metadata: {}, live: { stage: "analyzing" } }];
      });
      const ctl = new AbortController();
      ctlRef.current = ctl;
      setStreaming(true);
      try {
        await streamChat(
          {
            conversationId: convIdRef.current,
            message,
            regenerate: regenerate || undefined,
            clientMessageId,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            overrides: { webSearch: toggles.web, rag: toggles.rag, personalContext: toggles.personalContext, debug: settings?.debugMode },
          },
          applyEvent,
          ctl.signal,
        );
        // stream ended without `done` (e.g. server dropped): never leave a message spinning
        patchAsst((m) => (m.status === "streaming" ? { ...m, status: m.content ? "complete" : "error", live: undefined, metadata: m.content ? m.metadata : { ...m.metadata, error: { code: "ai_unavailable", message: "The response ended unexpectedly." } } } : m));
      } catch (e) {
        if (!gotMeta.current && !regenerate && (e as Error).name !== "AbortError") failedSend.current = { text: message, id: clientMessageId as string };
        if (e instanceof ApiClientError && e.code === "conflict") {
          // the server already has this exact message (a retry or double-send): show what it has instead of an error
          const tmpIds = new Set([asstTmp, userTmpRef.current]);
          setMessages((ms) => ms.filter((m) => !tmpIds.has(m.id)));
          failedSend.current = null;
          toast("That message was already sent.", "info");
          if (convIdRef.current) setTimeout(() => void syncFromServer(true), 300);
        } else if ((e as Error).name === "AbortError") patchAsst((m) => ({ ...m, status: "cancelled", live: undefined }));
        else if (gotEvents.current && !(e instanceof ApiClientError)) {
          // the connection dropped mid-answer: the server keeps what it had — say so, then re-sync from it
          patchAsst((m) => ({ ...m, status: "error", live: undefined, connectionLost: true }));
          setTimeout(() => void syncFromServer(true), 1500);
        } else {
          const ce = e as ApiClientError;
          patchAsst((m) => ({ ...m, status: "error", live: undefined, metadata: { ...m.metadata, error: { code: ce.code ?? "internal", message: errorMessage(e) } } }));
        }
      } finally {
        inFlight.current = false;
        setStreaming(false);
        ctlRef.current = null;
        refreshConversations();
        refreshStatus();
        setCtxRefresh((n) => n + 1);
        setMessages((ms) => {
          lastSig.current = signature(ms);
          return ms;
        });
      }
    },
    [streaming, toggles.web, toggles.rag, toggles.personalContext, settings?.debugMode, applyEvent, patchAsst, refreshConversations, refreshStatus, syncFromServer, toast],
  );

  const send = useCallback(
    (text?: string) => {
      const msg = (text ?? input).trim();
      if (!msg) return;
      setInput("");
      clearDraft(convIdRef.current);
      void run(msg, false);
    },
    [input, run],
  );
  const sendRef = useRef(send);
  sendRef.current = send;

  // arriving with ?ask=… (e.g. from the setup guide) starts that question once
  const askedRef = useRef(false);
  useEffect(() => {
    if (conversationId || askedRef.current) return;
    const ask = new URLSearchParams(window.location.search).get("ask");
    if (!ask) return;
    askedRef.current = true;
    window.history.replaceState(null, "", "/");
    setTimeout(() => sendRef.current(ask), 0);
  }, [conversationId]);

  const regenerate = useCallback(() => {
    const lastUser = [...messagesRef.current].reverse().find((m) => m.role === "user");
    if (lastUser) void run(lastUser.content, true);
  }, [run]);
  const feedback = useCallback(
    async (m: UIMessage, rating: "up" | "down") => {
      const same = m.feedback === rating;
      setMessages((ms) => ms.map((x) => (x.id === m.id ? { ...x, feedback: same ? null : rating } : x)));
      try {
        if (same) await api.del(`/api/messages/${m.id}/feedback`);
        else await api.post(`/api/messages/${m.id}/feedback`, { rating });
      } catch (e) {
        setMessages((ms) => ms.map((x) => (x.id === m.id ? { ...x, feedback: m.feedback } : x)));
        toast(errorMessage(e), "error");
      }
    },
    [toast],
  );
  const onCite = useCallback((target: CitationTarget, messageId: string) => setCitation({ target, messageId }), []);
  const onEdit = useCallback((text: string) => {
    setInput(text);
    window.dispatchEvent(new Event("pw:focus-composer"));
    toast("Edit your message, then send — it’s added as a new message.", "info");
  }, [toast]);
  const onContinue = useCallback(() => sendRef.current("Please continue from where you left off."), []);
  const onReload = useCallback(() => {
    void syncFromServer(true).then((ok) => toast(ok ? "Reloaded what was saved." : "Couldn’t reach the server yet — try again in a moment.", ok ? "success" : "error"));
  }, [syncFromServer, toast]);

  const toggleStar = async () => {
    if (!convId) return;
    const next = !starred;
    setStarred(next);
    try {
      await api.patch(`/api/conversations/${convId}`, { starred: next });
      refreshConversations();
    } catch (e) {
      setStarred(!next);
      toast(errorMessage(e), "error");
    }
  };
  const rename = async (t: string) => {
    if (!convId) return;
    const prev = title;
    setTitle(t);
    patchConversationLocal(convId, { title: t });
    try {
      await api.patch(`/api/conversations/${convId}`, { title: t });
    } catch (e) {
      setTitle(prev);
      patchConversationLocal(convId, { title: prev });
      toast(errorMessage(e), "error");
    }
  };

  // ---- drop a file onto the chat → offer to add it to the knowledge base -------------------------
  const libraryOn = settings?.ragEnabled === true; // the documents library has no page and is off by default: no drop target then
  const onDragEnter = (e: React.DragEvent) => {
    if (!libraryOn || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    dragDepth.current++;
    setDragging(true);
  };
  const onDragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };
  const onDrop = (e: React.DragEvent) => {
    if (!libraryOn) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const f = e.dataTransfer.files?.[0];
    if (!f) return;
    const ext = f.name.slice(f.name.lastIndexOf(".")).toLowerCase();
    if (!UPLOAD_EXTS.includes(ext)) return void toast(`“${f.name}” isn’t a supported type. Use PDF, EPUB, Word, Markdown, text or HTML.`, "error");
    if (f.size > MAX_UPLOAD_MB * 1024 * 1024) return void toast(`“${f.name}” is over ${MAX_UPLOAD_MB} MB. Copy it into the knowledge/sources folder instead — big books are fine there.`, "error", { duration: 9000 });
    setDropFile(f);
  };
  const uploadDropped = async () => {
    if (!dropFile) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.set("file", dropFile);
      form.set("visibility", "USER_PRIVATE");
      await api.upload("/api/knowledge/upload", form);
      toast(`“${dropFile.name}” was added — it’s being indexed in the background.`, "success");
      refreshStatus();
      setDropFile(null);
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setUploading(false);
    }
  };

  // latest answer's domains when reloading a conversation
  const used = useMemo(() => {
    const s = new Set<ContextDocSlug>(usedDomains);
    if (!s.size && !streaming) {
      const last = [...messages].reverse().find((m) => m.role === "assistant");
      last?.metadata.evidence?.forEach((e) => e.source.contextSlug && CONTEXT_DOC_SLUGS.includes(e.source.contextSlug) && s.add(e.source.contextSlug));
    }
    return s;
  }, [usedDomains, messages, streaming]);

  const empty = !loading && messages.length === 0;
  const lastAssistantIdx = messages.map((m) => m.role).lastIndexOf("assistant");
  const lastUserIdx = messages.map((m) => m.role).lastIndexOf("user");
  const debugOn = !!settings?.debugMode;
  const showSources = settings?.showSources ?? true;

  return (
    <div className="flex h-full">
      <div className="relative flex min-w-0 flex-1 flex-col" onDragEnter={onDragEnter} onDragOver={(e) => e.dataTransfer.types.includes("Files") && e.preventDefault()} onDragLeave={onDragLeave} onDrop={onDrop}>
        <PageHeader
          title={<EditableTitle title={title} canEdit={!!convId && !streaming} onRename={rename} />}
          subtitle={settings ? `${settings.model} · configured provider` : undefined}
          actions={
            <>
              {convId && (
                <IconButton label={starred ? "Unstar conversation" : "Star conversation"} onClick={toggleStar}>
                  <Star className={`size-4 ${starred ? "fill-current text-doc" : ""}`} />
                </IconButton>
              )}
              <IconButton label="Life context" onClick={togglePanel}>
                <PanelRightOpen className="size-4" />
              </IconButton>
            </>
          }
        />
        <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="mx-auto w-full max-w-3xl space-y-7 px-4 py-6 sm:px-6">
            {loading && <SkeletonList rows={3} />}
            {loadError && <EmptyState title={loadError} action={<button className="text-sm text-accent underline" onClick={() => router.push("/")}>Start a new chat</button>} />}
            {empty && !loadError && <HomeScreen toggles={toggles} onPick={(t) => send(t)} />}
            {messages.map((m, i) => (
              <MessageItem
                key={m.id}
                m={m}
                isLast={i === lastAssistantIdx && !streaming}
                isLastUser={i === lastUserIdx}
                busy={streaming}
                showSources={showSources}
                debugEnabled={debugOn && m.role === "assistant"}
                debugData={debugMap[m.id]}
                onCite={onCite}
                onRegenerate={regenerate}
                onFeedback={feedback}
                onEdit={onEdit}
                onReload={onReload}
                onContinue={onContinue}
              />
            ))}
          </div>
        </div>

        {jump && (
          <button onClick={jumpToLatest} className="absolute bottom-36 left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-line-strong bg-surface px-3.5 py-1.5 text-[13px] font-medium text-ink shadow-md hover:bg-surface-2 max-sm:bottom-40" data-testid="jump-latest">
            <ArrowDown className="size-3.5" /> {streaming ? "Answer in progress" : "Jump to latest"}
          </button>
        )}
        {settings === null && <div className="px-4"><Notice tone="warn" className="mx-auto max-w-3xl">Settings couldn’t be loaded yet — using defaults.</Notice></div>}
        <Composer value={input} onChange={setInput} onSend={(t) => send(t)} onStop={() => ctlRef.current?.abort()} streaming={streaming} toggles={toggles} onToggle={(k) => setOverrides((o) => ({ ...o, [k]: !toggles[k] }))} disabled={loading || !!loadError} offline={!online} />

        {dragging && (
          <div className="pointer-events-none absolute inset-2 z-40 grid place-items-center rounded-2xl border-2 border-dashed border-accent bg-accent-soft/80 text-accent backdrop-blur-sm" aria-hidden>
            <div className="flex flex-col items-center gap-2 text-center">
              <FileUp className="size-8" />
              <p className="font-serif text-xl">Drop to add to your knowledge</p>
              <p className="text-sm">PDF, EPUB, Word, Markdown, text or HTML — kept private to you</p>
            </div>
          </div>
        )}
      </div>

      {panelOpen && (
        <aside className="hidden w-80 shrink-0 border-l border-line bg-surface-2/40 xl:block" aria-label="Life context">
          <LifeContextPanel used={used} refreshKey={ctxRefresh} onCollapse={togglePanel} />
        </aside>
      )}
      <Drawer open={panelDrawer} onClose={() => setPanelDrawer(false)} title="Life Context" width="sm:w-[380px]">
        <LifeContextPanel used={used} refreshKey={ctxRefresh} />
      </Drawer>
      <SourceDrawer target={citation?.target ?? null} messageId={citation?.messageId ?? null} onClose={() => setCitation(null)} />
      <Modal open={!!dropFile} onClose={() => !uploading && setDropFile(null)} title="Add to your knowledge?" footer={<><Button onClick={() => setDropFile(null)} disabled={uploading}>Cancel</Button><Button variant="primary" onClick={uploadDropped} loading={uploading}>Add privately</Button></>}>
        <p className="text-sm text-ink-soft">“<b>{dropFile?.name}</b>” will be indexed so I can search and cite it in future answers. It is stored by this installation and marked <b>private</b> — an application visibility label. Indexing and later answers can send text to your configured provider.</p>
      </Modal>
    </div>
  );
}
