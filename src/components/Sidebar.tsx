"use client";
import { Archive, BookOpen, Brain, ChevronDown, ChevronRight, MoreHorizontal, Pencil, Plus, Search, Settings as SettingsIcon, Sparkles, Star, Trash2, X, ArchiveRestore } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { Button, IconButton, Menu, Modal, Skeleton } from "@/components/ui";
import { api, errorMessage, qs } from "@/lib/api";
import { cn } from "@/lib/cn";
import { groupConversations } from "@/lib/group";
import type { ListConversationsResponse } from "@/shared/api";
import type { ConversationDTO } from "@/shared/types";

export function Wordmark() {
  return (
    <Link href="/" className="flex items-center gap-2.5 px-1" aria-label="Project Wellbeing — home">
      <span className="grid size-7 place-items-center rounded-lg bg-accent text-accent-ink">
        <span className="block size-3 rounded-full border-2 border-current" />
      </span>
      <span className="whitespace-nowrap text-[13px] font-semibold tracking-[0.14em] text-accent">PROJECT WELLBEING</span>
    </Link>
  );
}

const NAV = [
  { href: "/context", label: "Life Context", icon: Sparkles, badge: "context" as const },
  { href: "/knowledge", label: "Knowledge", icon: BookOpen, badge: null },
  { href: "/memories", label: "Memories", icon: Brain, badge: "memory" as const },
  { href: "/settings", label: "Settings", icon: SettingsIcon, badge: null },
];

export function Sidebar() {
  const { conversations, conversationsLoading, conversationsError, refreshConversations, setPaletteOpen, toast, status } = useApp();
  const router = useRouter();
  const pathname = usePathname();
  const [q, setQ] = useState("");
  const [results, setResults] = useState<ConversationDTO[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [archived, setArchived] = useState<ConversationDTO[]>([]);
  const [deleting, setDeleting] = useState<ConversationDTO | null>(null);

  const loadArchived = useCallback(async () => {
    try {
      const r = await api.get<ListConversationsResponse>(`/api/conversations${qs({ archived: true, limit: 100 })}`);
      setArchived(r.conversations);
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }, [toast]);

  useEffect(() => {
    if (showArchived) loadArchived();
  }, [showArchived, loadArchived]);

  // debounced server-side search (title, summary, message text)
  useEffect(() => {
    if (!q.trim()) {
      setResults(null);
      return;
    }
    setSearching(true);
    const ctl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const r = await api.get<ListConversationsResponse>(`/api/conversations${qs({ q: q.trim(), limit: 40 })}`, ctl.signal);
        setResults(r.conversations);
      } catch (e) {
        if ((e as Error).name !== "AbortError") setResults([]);
      } finally {
        setSearching(false);
      }
    }, 250);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [q]);

  const refreshAll = async () => {
    await refreshConversations();
    if (showArchived) await loadArchived();
  };

  const act = async (c: ConversationDTO, patch: { starred?: boolean; archived?: boolean; title?: string }) => {
    try {
      await api.patch(`/api/conversations/${c.id}`, patch);
      await refreshAll();
      if (patch.archived && pathname === `/c/${c.id}`) router.push("/");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  };
  const doDelete = async () => {
    if (!deleting) return;
    const id = deleting.id;
    try {
      await api.del(`/api/conversations/${id}`);
      setDeleting(null);
      await refreshAll();
      if (pathname === `/c/${id}`) router.push("/");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  };

  const groups = groupConversations(conversations);
  const newChat = () => {
    window.dispatchEvent(new Event("pw:new-chat"));
    router.push("/");
  };

  return (
    <div className="flex h-full flex-col">
      <div className="px-4 pb-4 pt-4.5">
        <Wordmark />
        {status?.instance && <p className="mt-2 px-1 text-xs font-medium text-ink-faint" aria-label="Active vault">Vault: {status.instance}</p>}
      </div>
      <div className="space-y-2 px-3">
        <Button variant="primary" className="w-full" onClick={newChat}>
          <Plus className="size-4" /> New chat
        </Button>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-ink-faint" aria-hidden />
          <input
            aria-label="Search conversations"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search conversations"
            className="h-9 w-full rounded-[10px] border border-line bg-surface-2 pl-8 pr-8 text-sm placeholder:text-ink-faint focus:border-accent focus:outline-none"
          />
          {q && (
            <button aria-label="Clear search" className="absolute right-2 top-2 text-ink-faint hover:text-ink" onClick={() => setQ("")}>
              <X className="size-4" />
            </button>
          )}
        </div>
      </div>

      <nav aria-label="Conversations" className="mt-3 min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {q.trim() ? (
          <Section label={searching ? "Searching…" : `Results (${results?.length ?? 0})`}>
            {results?.map((c) => <Item key={c.id} c={c} active={pathname === `/c/${c.id}`} onAct={act} onDelete={setDeleting} showSnippet />)}
            {results && results.length === 0 && !searching && <p className="px-3 py-2 text-sm text-ink-faint">No matches.</p>}
          </Section>
        ) : conversationsLoading ? (
          <div role="status" aria-label="Loading conversations" className="space-y-2 px-2 py-3">
            {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-7" />)}
          </div>
        ) : conversationsError ? (
          <p className="px-3 py-3 text-sm text-danger">{conversationsError}</p>
        ) : conversations.length === 0 ? (
          <p className="px-3 py-4 text-sm text-ink-faint">No conversations yet. Start one to build your saved history.</p>
        ) : (
          <>
            {groups.starred.length > 0 && (
              <Section label="Starred">{groups.starred.map((c) => <Item key={`s-${c.id}`} c={c} active={pathname === `/c/${c.id}`} onAct={act} onDelete={setDeleting} />)}</Section>
            )}
            {([["Today", groups.today], ["Yesterday", groups.yesterday], ["Previous 7 days", groups.week], ["Older", groups.older]] as const).map(
              ([label, list]) =>
                list.length > 0 && (
                  <Section key={label} label={label}>
                    {list.map((c) => <Item key={c.id} c={c} active={pathname === `/c/${c.id}`} onAct={act} onDelete={setDeleting} />)}
                  </Section>
                ),
            )}
          </>
        )}
        <div className="mt-2 px-1">
          <button onClick={() => setShowArchived((s) => !s)} className="flex items-center gap-1 px-2 py-1 text-xs font-medium uppercase tracking-wide text-ink-faint hover:text-ink">
            {showArchived ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />} Archived
          </button>
          {showArchived && (archived.length ? archived.map((c) => <Item key={c.id} c={c} active={pathname === `/c/${c.id}`} onAct={act} onDelete={setDeleting} />) : <p className="px-3 py-1 text-sm text-ink-faint">Nothing archived.</p>)}
        </div>
      </nav>

      <div className="border-t border-line px-2 py-2">
        <button onClick={() => setPaletteOpen(true)} className="mb-1 flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-sm text-ink-soft hover:bg-surface-2">
          <span className="flex items-center gap-2"><Search className="size-4" /> Search everything</span>
          <kbd className="rounded border border-line px-1.5 text-[11px] text-ink-faint">⌘K</kbd>
        </button>
        {NAV.filter((item) => item.href !== "/knowledge").map(({ href, label, icon: Icon, badge }) => {
          const n = badge === "memory" ? status?.inbox.memoryCandidates ?? 0 : badge === "context" ? status?.inbox.contextCandidates ?? 0 : 0;
          const target = badge === "context" && n > 0 && status?.inbox.contextBatchId ? `/context/build?batch=${status.inbox.contextBatchId}` : badge === "memory" && n > 0 ? "/memories?tab=candidate" : href;
          return (
            <Link key={href} href={target} aria-current={pathname.startsWith(href) ? "page" : undefined} className={cn("flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm hover:bg-surface-2 [@media(pointer:coarse)]:py-2.5", pathname.startsWith(href) ? "bg-accent-soft font-medium text-accent" : "text-ink-soft")}>
              <Icon className="size-4" /> {label}
              {n > 0 && (
                <span className="ml-auto rounded-full bg-accent px-1.5 text-[11px] font-medium leading-5 text-accent-ink" title={badge === "memory" ? `${n} memor${n === 1 ? "y" : "ies"} waiting for your review` : `${n} extracted item${n === 1 ? "" : "s"} waiting for your review`}>
                  <span className="sr-only">{n} to review</span>
                  <span aria-hidden>{n > 99 ? "99+" : n}</span>
                </span>
              )}
            </Link>
          );
        })}
      </div>

      <Modal open={!!deleting} onClose={() => setDeleting(null)} title="Delete conversation?" footer={<><Button onClick={() => setDeleting(null)}>Cancel</Button><Button variant="danger" onClick={doDelete}>Delete permanently</Button></>}>
        <p className="text-sm text-ink-soft">“{deleting?.title}” and all its messages will be permanently removed from this machine. This can’t be undone.</p>
      </Modal>
    </div>
  );
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mb-2">
      <h2 className="px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-faint">{label}</h2>
      <ul>{children}</ul>
    </div>
  );
}

function Item({ c, active, onAct, onDelete, showSnippet }: { c: ConversationDTO; active: boolean; onAct: (c: ConversationDTO, p: { starred?: boolean; archived?: boolean; title?: string }) => void; onDelete: (c: ConversationDTO) => void; showSnippet?: boolean }) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(c.title);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);
  const commit = () => {
    setEditing(false);
    const t = title.trim();
    if (t && t !== c.title) onAct(c, { title: t });
    else setTitle(c.title);
  };
  return (
    <li className={cn("group relative flex items-center rounded-lg", active ? "bg-accent-soft shadow-[inset_3px_0_0_var(--accent)]" : "hover:bg-surface-2")}>
      {editing ? (
        <input
          ref={inputRef}
          value={title}
          aria-label="Conversation title"
          maxLength={120}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") {
              setTitle(c.title);
              setEditing(false);
            }
          }}
          className="mx-1 my-1 h-7 min-w-0 flex-1 rounded-md border border-accent bg-surface px-2 text-sm focus:outline-none"
        />
      ) : (
        <Link href={`/c/${c.id}`} className="min-w-0 flex-1 px-3 py-1.5">
          <span className={cn("flex items-center gap-1 truncate text-sm", active ? "font-medium" : "text-ink")}>
            {c.starred && <Star className="size-3 shrink-0 fill-current text-doc" aria-label="Starred" />}
            <span className="truncate">{c.title}</span>
          </span>
          {showSnippet && c.snippet && <span className="block truncate text-xs text-ink-faint">{c.snippet}</span>}
        </Link>
      )}
      {!editing && (
        <div className="pr-1 opacity-0 focus-within:opacity-100 group-hover:opacity-100 max-lg:opacity-100">
          <Menu
            trigger={<IconButton label="Conversation actions" className="size-7"><MoreHorizontal className="size-4" /></IconButton>}
            items={[
              { label: "Rename", icon: <Pencil className="size-3.5" />, onClick: () => setEditing(true) },
              { label: c.starred ? "Unstar" : "Star", icon: <Star className="size-3.5" />, onClick: () => onAct(c, { starred: !c.starred }) },
              { label: c.archived ? "Unarchive" : "Archive", icon: c.archived ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />, onClick: () => onAct(c, { archived: !c.archived }) },
              "sep",
              { label: "Delete…", danger: true, icon: <Trash2 className="size-3.5" />, onClick: () => onDelete(c) },
            ]}
          />
        </div>
      )}
    </li>
  );
}
