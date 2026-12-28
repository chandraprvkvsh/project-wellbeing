"use client";
import { BookOpen, Brain, MessageSquare, Moon, Plus, Search, Settings as SettingsIcon, Sparkles, LifeBuoy } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useApp } from "@/components/AppProvider";
import { Spinner } from "@/components/ui";
import { api, qs } from "@/lib/api";
import { cn } from "@/lib/cn";
import { plainSnippet } from "@/lib/format";
import type { GlobalSearchResponse } from "@/shared/api";

interface Entry {
  key: string;
  group: string;
  title: string;
  sub?: string;
  icon: ReactNode;
  href?: string;
  /** an action instead of a navigation */
  run?: () => void;
}

const NAV_ENTRIES: Entry[] = [
  { key: "q-new", group: "Go to", title: "New chat", icon: <Plus className="size-4" />, href: "/" },
  { key: "q-ctx", group: "Go to", title: "Life Context", icon: <Sparkles className="size-4" />, href: "/context" },
  { key: "q-build", group: "Go to", title: "Build My Life Context", icon: <Sparkles className="size-4" />, href: "/context/build" },
  { key: "q-mem", group: "Go to", title: "Memories", icon: <Brain className="size-4" />, href: "/memories" },
  { key: "q-set", group: "Go to", title: "Settings", icon: <SettingsIcon className="size-4" />, href: "/settings" },
];

export function CommandPalette() {
  const { paletteOpen, setPaletteOpen, settings, updateSettings, setSetupOpen } = useApp();
  const router = useRouter();
  const [q, setQ] = useState("");
  const [res, setRes] = useState<GlobalSearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (paletteOpen) {
      setQ("");
      setRes(null);
      setActive(0);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [paletteOpen]);

  useEffect(() => {
    if (!paletteOpen || q.trim().length < 2) {
      setRes(null);
      setError(null);
      return;
    }
    setLoading(true);
    const ctl = new AbortController();
    const t = setTimeout(async () => {
      try {
        setRes(await api.get<GlobalSearchResponse>(`/api/search${qs({ q: q.trim() })}`, ctl.signal));
        setError(null);
      } catch (e) {
        if ((e as Error).name !== "AbortError") setError("Search is unavailable right now.");
      } finally {
        setLoading(false);
      }
    }, 250);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [q, paletteOpen]);

  const actions = useMemo<Entry[]>(
    () => [
      { key: "a-theme", group: "Actions", title: "Toggle dark / light theme", icon: <Moon className="size-4" />, run: () => void updateSettings({ theme: document.documentElement.classList.contains("dark") ? "light" : "dark" }) },
      { key: "a-setup", group: "Actions", title: "Open the setup guide", icon: <LifeBuoy className="size-4" />, run: () => setSetupOpen(true) },
      ...(settings ? [{ key: "a-depth", group: "Actions", title: settings.researchDepth === "deep" ? "Research depth: switch to Quick" : "Research depth: switch to Deep", sub: "How hard web research digs", icon: <SettingsIcon className="size-4" />, run: () => void updateSettings({ researchDepth: settings.researchDepth === "deep" ? "quick" : "deep" }) } as Entry] : []),
    ],
    [updateSettings, setSetupOpen, settings],
  );
  const QUICK = useMemo(() => [...NAV_ENTRIES, ...actions], [actions]);

  const entries = useMemo<Entry[]>(() => {
    if (!res) return q.trim() ? QUICK.filter((e) => `${e.title} ${e.sub ?? ""}`.toLowerCase().includes(q.toLowerCase())) : QUICK;
    const out: Entry[] = [];
    res.conversations.forEach((c) => out.push({ key: `c-${c.id}`, group: "Conversations", title: c.title, sub: c.snippet, icon: <MessageSquare className="size-4" />, href: `/c/${c.id}` }));
    res.memories.forEach((m) => out.push({ key: `m-${m.id}`, group: "Memories", title: m.content, sub: m.status, icon: <Brain className="size-4" />, href: `/memories?focus=${m.id}` }));
    res.context.forEach((d) => out.push({ key: `x-${d.slug}`, group: "Life Context", title: d.title, sub: plainSnippet(d.snippet, 100), icon: <Sparkles className="size-4" />, href: `/context?doc=${d.slug}` }));
    res.knowledge.forEach((k) => out.push({ key: `k-${k.chunkId}`, group: "Knowledge", title: k.title, sub: plainSnippet(k.snippet, 100), icon: <BookOpen className="size-4" />, href: `/knowledge?source=${k.sourceId}` }));
    return out;
  }, [res, q, QUICK]);

  useEffect(() => setActive(0), [entries.length]);
  if (!paletteOpen) return null;

  const go = (e: Entry) => {
    setPaletteOpen(false);
    if (e.run) e.run();
    if (!e.href) return;
    if (e.href === "/" && !e.run) window.dispatchEvent(new Event("pw:new-chat"));
    router.push(e.href);
  };
  const onKey = (ev: React.KeyboardEvent) => {
    if (ev.key === "Escape") setPaletteOpen(false);
    else if (ev.key === "ArrowDown") {
      ev.preventDefault();
      setActive((a) => Math.min(entries.length - 1, a + 1));
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (ev.key === "Enter" && entries[active]) go(entries[active]);
  };

  let lastGroup = "";
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 pt-[12vh]" onMouseDown={(e) => e.target === e.currentTarget && setPaletteOpen(false)}>
      <div role="dialog" aria-modal="true" aria-label="Search everything" className="w-full max-w-xl overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl">
        <div className="flex items-center gap-2 border-b border-line px-4">
          <Search className="size-4 text-ink-faint" aria-hidden />
          <input ref={inputRef} aria-label="Search conversations, memories, context and knowledge" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} placeholder="Search conversations, memories, context, knowledge…" className="h-12 flex-1 bg-transparent text-sm focus:outline-none" />
          {loading && <Spinner />}
        </div>
        <div className="max-h-[50vh] overflow-y-auto p-2">
          {error && <p className="px-3 py-2 text-sm text-danger">{error}</p>}
          {entries.length === 0 && !loading && <p className="px-3 py-6 text-center text-sm text-ink-faint">{q.trim().length < 2 ? "Type to search." : "Nothing found."}</p>}
          {entries.map((e, i) => {
            const header = e.group !== lastGroup ? e.group : null;
            lastGroup = e.group;
            return (
              <div key={e.key}>
                {header && <div className="px-3 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-ink-faint">{header}</div>}
                <button onMouseEnter={() => setActive(i)} onClick={() => go(e)} className={cn("flex w-full items-start gap-3 rounded-lg px-3 py-2 text-left", i === active && "bg-surface-2")}>
                  <span className="mt-0.5 text-ink-faint">{e.icon}</span>
                  <span className="min-w-0">
                    <span className="block truncate text-sm">{e.title}</span>
                    {e.sub && <span className="block truncate text-xs text-ink-faint">{e.sub}</span>}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
