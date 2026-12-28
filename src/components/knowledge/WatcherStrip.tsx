"use client";
import { AlertTriangle, ChevronDown, ChevronRight, FilePlus2, FileX2, Info, Pause, Play, RefreshCw, Repeat, Replace } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { Button, Spinner } from "@/components/ui";
import { agoShort } from "@/components/knowledge/status";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";

interface WatcherEvent {
  id: number;
  at: string;
  kind: "added" | "updated" | "removed" | "renamed" | "unchanged" | "failed" | "info" | "error";
  path: string | null;
  message: string | null;
}
export interface WatcherDetails {
  enabled: boolean;
  folder: string;
  lastScanAt: string | null;
  pending: number;
  lastError: string | null;
  paused: boolean;
  scanning: boolean;
  intervalSeconds: number;
  isLeader: boolean;
  events: WatcherEvent[];
}

const ICON: Record<WatcherEvent["kind"], { icon: typeof Info; cls: string }> = {
  added: { icon: FilePlus2, cls: "text-local" },
  updated: { icon: Replace, cls: "text-local" },
  renamed: { icon: Repeat, cls: "text-accent" },
  removed: { icon: FileX2, cls: "text-warn" },
  unchanged: { icon: Info, cls: "text-ink-faint" },
  failed: { icon: AlertTriangle, cls: "text-danger" },
  error: { icon: AlertTriangle, cls: "text-danger" },
  info: { icon: Info, cls: "text-ink-faint" },
};

/** One calm line: is the knowledge folder being watched, when it last looked, what is waiting — plus an activity log. */
export function WatcherStrip({ onActivity }: { onActivity?: () => void }) {
  const { toast } = useApp();
  const [d, setD] = useState<WatcherDetails | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const lastChange = useRef<number>(0);

  const load = useCallback(async () => {
    try {
      const r = await api.get<WatcherDetails>("/api/knowledge/watcher");
      setD(r);
      const newest = r.events[0]?.id ?? 0;
      if (newest !== lastChange.current) {
        if (lastChange.current !== 0) onActivity?.(); // something happened → refresh the source list
        lastChange.current = newest;
      }
    } catch {
      /* keep the previous strip; the page shows its own errors */
    }
  }, [onActivity]);

  useEffect(() => {
    load();
    const t = setInterval(() => {
      setNow(Date.now());
      load();
    }, 5000);
    return () => clearInterval(t);
  }, [load]);

  const act = async (action: "scan" | "pause" | "resume") => {
    setBusy(action);
    try {
      setD(await api.post<WatcherDetails>("/api/knowledge/watcher", { action }));
      if (action === "scan") toast("Looking for new or changed files…", "info");
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(null);
    }
  };

  if (!d) return <div className="h-10 animate-pulse rounded-xl bg-surface-2" aria-hidden />;
  const off = !d.enabled && !d.paused; // switched off by the environment
  const dot = off ? "bg-ink-faint" : d.paused ? "bg-warn" : d.lastError ? "bg-danger" : "bg-local";
  const status = off ? "Folder watching is switched off (KNOWLEDGE_WATCH=false)" : d.paused ? "Watching paused" : "Watching";

  return (
    <div className="rounded-xl border border-line bg-surface">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 text-sm">
        <span className={cn("size-2 shrink-0 rounded-full", dot, !d.paused && !off && d.scanning && "animate-pulse")} aria-hidden />
        <span className="text-ink">
          {status} <code className="rounded bg-surface-2 px-1 py-0.5 text-xs">{d.folder}</code>
        </span>
        {!off && (
          <span className="text-xs text-ink-faint" aria-live="polite">
            {d.scanning ? <span className="inline-flex items-center gap-1"><Spinner className="size-3" /> scanning…</span> : <>last scan {agoShort(d.lastScanAt, now)}</>}
            {d.pending > 0 && <> · {d.pending} file{d.pending === 1 ? "" : "s"} settling</>}
          </span>
        )}
        <span className="ml-auto flex items-center gap-1.5">
          {!off && (
            <Button size="sm" onClick={() => act(d.paused ? "resume" : "pause")} loading={busy === "pause" || busy === "resume"}>
              {d.paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />} {d.paused ? "Resume" : "Pause"}
            </Button>
          )}
          <Button size="sm" onClick={() => act("scan")} loading={busy === "scan"} disabled={d.scanning}>
            <RefreshCw className="size-3.5" /> Scan now
          </Button>
          <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-ink-soft hover:bg-surface-2">
            {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />} Activity
          </button>
        </span>
      </div>
      {d.lastError && <p className="border-t border-line px-3 py-1.5 text-xs text-danger">Last scan problem: {d.lastError}</p>}
      {!open && !d.lastError && !off && <p className="sr-only">Drop files into {d.folder} and they are indexed automatically.</p>}
      {open && (
        <div className="border-t border-line px-3 py-2">
          <p className="mb-2 text-xs text-ink-faint">
            Drop PDF, EPUB, DOCX, HTML, Markdown or text files into <b>{d.folder}</b> and they are indexed automatically (checked every {d.intervalSeconds} s). Removing a file never deletes your index.
          </p>
          {d.events.length === 0 ? (
            <p className="text-sm text-ink-faint">Nothing has happened yet.</p>
          ) : (
            <ul className="max-h-56 space-y-1 overflow-y-auto pr-1">
              {d.events.map((e) => {
                const { icon: Icon, cls } = ICON[e.kind];
                return (
                  <li key={e.id} className="flex items-start gap-2 text-[13px]">
                    <Icon className={cn("mt-0.5 size-3.5 shrink-0", cls)} aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="font-medium">{e.kind}</span>
                      {e.path && <span className="text-ink-soft"> · {e.path.replace(/^knowledge\/sources\//, "")}</span>}
                      {e.message && <span className="block truncate text-xs text-ink-faint" title={e.message}>{e.message}</span>}
                    </span>
                    <time className="shrink-0 text-[11px] text-ink-faint" dateTime={e.at}>{agoShort(e.at, now)}</time>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
