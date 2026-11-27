"use client";
import { X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { ListConversationsResponse, SettingsDTO, SystemStatusDTO } from "@/shared/api";
import type { ConversationDTO } from "@/shared/types";

type ToastKind = "info" | "error" | "success";
interface Toast {
  id: number;
  message: string;
  kind: ToastKind;
  action?: { label: string; onClick: () => void };
  duration: number;
}
export interface ToastOptions {
  action?: Toast["action"];
  duration?: number;
}
export interface UndoableOptions {
  /** Shown in the toast, e.g. "Memory rejected". */
  message: string;
  /** Runs when the undo window closes (or immediately if the page is being left). */
  run: () => Promise<unknown>;
  /** Runs if the user presses Undo (restore optimistic UI here). */
  onUndo?: () => void;
  /** Called if `run` fails. */
  onError?: (e: unknown) => void;
  delay?: number;
}

interface AppCtx {
  settings: SettingsDTO | null;
  settingsError: string | null;
  updateSettings: (patch: Partial<SettingsDTO>) => Promise<SettingsDTO | null>;
  conversations: ConversationDTO[];
  conversationsLoading: boolean;
  conversationsError: string | null;
  refreshConversations: () => Promise<void>;
  patchConversationLocal: (id: string, patch: Partial<ConversationDTO>) => void;
  sidebarOpen: boolean;
  setSidebarOpen: (v: boolean) => void;
  paletteOpen: boolean;
  setPaletteOpen: (v: boolean) => void;
  toast: (message: string, kind?: ToastKind, opts?: ToastOptions) => number;
  dismissToast: (id: number) => void;
  /** Optimistic action with a real undo window: `run` only fires after `delay` ms unless undone. */
  undoable: (o: UndoableOptions) => void;
  status: SystemStatusDTO | null;
  refreshStatus: () => Promise<void>;
  setupOpen: boolean;
  setSetupOpen: (v: boolean) => void;
  online: boolean;
}

const Ctx = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("useApp must be used inside <AppProvider>");
  return c;
}

export function applyTheme(theme: "system" | "light" | "dark") {
  try {
    localStorage.setItem("pw-theme", theme);
  } catch {
    /* storage unavailable */
  }
  const dark = theme === "dark" || (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<SettingsDTO | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [conversations, setConversations] = useState<ConversationDTO[]>([]);
  const [conversationsLoading, setConvLoading] = useState(true);
  const [conversationsError, setConvError] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [status, setStatus] = useState<SystemStatusDTO | null>(null);
  const [online, setOnline] = useState(true);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastId = useRef(0);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismissToast = useCallback((id: number) => {
    const t = timers.current.get(id);
    if (t) clearTimeout(t);
    timers.current.delete(id);
    setToasts((l) => l.filter((x) => x.id !== id));
  }, []);

  const toast = useCallback(
    (message: string, kind: ToastKind = "info", opts: ToastOptions = {}) => {
      const id = ++toastId.current;
      const duration = opts.duration ?? (kind === "error" ? 7000 : opts.action ? 6000 : 3500);
      setToasts((l) => [...l.slice(-3), { id, message, kind, action: opts.action, duration }]);
      timers.current.set(id, setTimeout(() => dismissToast(id), duration));
      return id;
    },
    [dismissToast],
  );

  // ---- undoable actions: the work runs after the undo window, flushed if the page is left -------------------
  const pending = useRef(new Map<number, { run: () => Promise<unknown>; onError?: (e: unknown) => void }>());
  const undoable = useCallback(
    ({ message, run, onUndo, onError, delay = 6000 }: UndoableOptions) => {
      const key = ++toastId.current;
      pending.current.set(key, { run, onError });
      const fire = () => {
        const p = pending.current.get(key);
        if (!p) return;
        pending.current.delete(key);
        p.run().catch((e) => p.onError?.(e));
      };
      toast(message, "info", {
        duration: delay,
        action: {
          label: "Undo",
          onClick: () => {
            pending.current.delete(key);
            onUndo?.();
          },
        },
      });
      // when the toast expires (not undone) → run
      const t = setTimeout(fire, delay);
      timers.current.set(key, t);
    },
    [toast],
  );
  useEffect(() => {
    const flush = () => {
      for (const [k, p] of pending.current) {
        pending.current.delete(k);
        p.run().catch(() => undefined);
      }
    };
    const onVis = () => document.visibilityState === "hidden" && flush();
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  const refreshConversations = useCallback(async () => {
    try {
      const r = await api.get<ListConversationsResponse>("/api/conversations?archived=false&limit=200");
      setConversations(r.conversations);
      setConvError(null);
    } catch (e) {
      setConvError(errorMessage(e));
    } finally {
      setConvLoading(false);
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await api.get<SystemStatusDTO>("/api/system/status"));
    } catch {
      /* status is a nicety — the app works without it */
    }
  }, []);

  const patchConversationLocal = useCallback((id: string, patch: Partial<ConversationDTO>) => {
    setConversations((list) => list.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  }, []);

  useEffect(() => {
    refreshConversations();
    refreshStatus();
    api
      .get<SettingsDTO>("/api/settings")
      .then((s) => {
        setSettings(s);
        applyTheme(s.theme);
      })
      .catch((e) => setSettingsError(errorMessage(e)));
  }, [refreshConversations, refreshStatus]);

  // keep lists fresh when returning to the tab (another tab may have changed things)
  useEffect(() => {
    let last = Date.now();
    const onFocus = () => {
      if (document.visibilityState !== "visible" || Date.now() - last < 4000) return;
      last = Date.now();
      refreshConversations();
      refreshStatus();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [refreshConversations, refreshStatus]);

  // online / offline awareness
  useEffect(() => {
    setOnline(navigator.onLine);
    const on = () => {
      setOnline(true);
      refreshConversations();
      refreshStatus();
    };
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, [refreshConversations, refreshStatus]);

  // keep `system` theme in sync with the OS
  useEffect(() => {
    if (settings?.theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const on = () => applyTheme("system");
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [settings?.theme]);

  // global shortcuts: ⌘K / Ctrl+K palette; "/" focuses the composer
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
        return;
      }
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const t = e.target as HTMLElement | null;
        const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
        if (!typing) {
          e.preventDefault();
          window.dispatchEvent(new Event("pw:focus-composer"));
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const updateSettings = useCallback(
    async (patch: Partial<SettingsDTO>) => {
      const prev = settings;
      if (prev) setSettings({ ...prev, ...patch });
      if (patch.theme) applyTheme(patch.theme);
      try {
        const next = await api.put<SettingsDTO>("/api/settings", patch);
        setSettings(next);
        return next;
      } catch (e) {
        if (prev) {
          setSettings(prev);
          applyTheme(prev.theme);
        }
        toast(errorMessage(e), "error");
        return null;
      }
    },
    [settings, toast],
  );

  const value = useMemo<AppCtx>(
    () => ({ settings, settingsError, updateSettings, conversations, conversationsLoading, conversationsError, refreshConversations, patchConversationLocal, sidebarOpen, setSidebarOpen, paletteOpen, setPaletteOpen, toast, dismissToast, undoable, status, refreshStatus, setupOpen, setSetupOpen, online }),
    [settings, settingsError, updateSettings, conversations, conversationsLoading, conversationsError, refreshConversations, patchConversationLocal, sidebarOpen, paletteOpen, toast, dismissToast, undoable, status, refreshStatus, setupOpen, online],
  );

  return (
    <Ctx.Provider value={value}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-0 z-[60] flex flex-col items-center gap-2 px-4 pb-[max(1rem,env(safe-area-inset-bottom))]" aria-live="polite" aria-atomic="false">
        {toasts.map((t) => (
          <div
            key={t.id}
            role={t.kind === "error" ? "alert" : "status"}
            className={cn(
              "pointer-events-auto flex max-w-md items-center gap-3 rounded-xl py-2.5 pl-4 pr-2.5 text-sm shadow-lg",
              t.kind === "error" ? "bg-danger text-danger-ink" : t.kind === "success" ? "bg-accent text-accent-ink" : "bg-ink text-bg",
            )}
          >
            <span className="min-w-0 flex-1">{t.message}</span>
            {t.action && (
              <button
                onClick={() => {
                  t.action?.onClick();
                  dismissToast(t.id);
                }}
                className="shrink-0 rounded-md px-2 py-1 text-[13px] font-semibold underline underline-offset-2 hover:bg-white/15"
              >
                {t.action.label}
              </button>
            )}
            <button aria-label="Dismiss notification" onClick={() => dismissToast(t.id)} className="shrink-0 rounded-md p-1 opacity-70 hover:bg-white/15 hover:opacity-100">
              <X className="size-3.5" />
            </button>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}
