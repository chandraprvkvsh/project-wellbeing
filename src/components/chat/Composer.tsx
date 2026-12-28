"use client";
import { sensitiveStorage } from "@/lib/private-storage";
import { ArrowUp, Globe, Sparkles, Square, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";

export interface Toggles {
  web: boolean;
  rag: boolean;
  personalContext: boolean;
}

/** Server limit for one chat message (see POST /api/chat). */
export const MAX_MESSAGE_CHARS = 30_000;
const WARN_CHARS = 20_000;
const LARGE_PASTE = 6_000;
const CONTEXT_DRAFT_KEY = "pw.context.draft"; // same key the Build My Life Context page restores from

export function Composer({ value, onChange, onSend, onStop, streaming, toggles, onToggle, disabled, offline, placeholder }: { value: string; onChange: (v: string) => void; onSend: (text?: string) => void; onStop: () => void; streaming: boolean; toggles: Toggles; onToggle: (k: keyof Toggles) => void; disabled?: boolean; offline?: boolean; placeholder?: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const router = useRouter();
  const [largePaste, setLargePaste] = useState<number | null>(null);
  useEffect(() => {
    if (largePaste !== null && value.length < LARGE_PASTE / 2) setLargePaste(null);
  }, [value, largePaste]);
  useEffect(() => {
    const focus = () => ref.current?.focus();
    window.addEventListener("pw:focus-composer", focus);
    return () => window.removeEventListener("pw:focus-composer", focus);
  }, []);
  const turnIntoContext = () => {
    try {
      const prev = sensitiveStorage().getItem(CONTEXT_DRAFT_KEY) ?? "";
      sensitiveStorage().setItem(CONTEXT_DRAFT_KEY, prev ? `${prev}\n\n${value}` : value);
    } catch {
      /* storage unavailable: the text stays in the composer */
      return;
    }
    onChange("");
    setLargePaste(null);
    router.push("/context/build");
  };
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [value]);
  useEffect(() => ref.current?.focus(), []);

  const tooLong = value.length > MAX_MESSAGE_CHARS;
  const can = value.trim().length > 0 && !streaming && !disabled && !tooLong && !offline;
  const pill = (k: keyof Toggles, label: string, icon: React.ReactNode, title: string) => (
    <button
      type="button"
      role="switch"
      aria-checked={toggles[k]}
      title={title}
      onClick={() => onToggle(k)}
      className={cn("inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs transition-colors", toggles[k] ? "border-accent/40 bg-accent-soft text-accent" : "border-line text-ink-faint hover:text-ink-soft")}
    >
      {icon}
      {label}
    </button>
  );

  return (
    <div className="mx-auto w-full max-w-3xl px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-4 sm:pb-[max(1rem,env(safe-area-inset-bottom))]">
      {largePaste !== null && (
        <div role="status" className="mb-2 flex items-start gap-3 rounded-xl border border-accent/30 bg-accent-soft px-3.5 py-2.5 text-sm text-accent">
          <div className="min-w-0 flex-1">
            <b>That’s a long paste ({largePaste.toLocaleString()} characters).</b> If it’s about you — your story, goals, background — I can turn it into your private life context instead, with a review step before anything is kept.
            <div className="mt-1.5 flex flex-wrap gap-3 text-[13px]">
              <button onClick={turnIntoContext} className="font-semibold underline underline-offset-2">Build my context from this</button>
              <button onClick={() => setLargePaste(null)} className="underline underline-offset-2">Send it as a message</button>
            </div>
          </div>
          <button aria-label="Dismiss" onClick={() => setLargePaste(null)} className="shrink-0 rounded-md p-1 hover:bg-accent/10"><X className="size-4" /></button>
        </div>
      )}
      <div className="rounded-[20px] border border-line-strong bg-surface shadow-md focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/25">
        <textarea
          ref={ref}
          aria-label="Your message"
          rows={1}
          value={value}
          placeholder={placeholder ?? "What’s on your mind?"}
          onChange={(e) => onChange(e.target.value)}
          onPaste={(e) => {
            const t = e.clipboardData?.getData("text") ?? "";
            if (t.length >= LARGE_PASTE) setLargePaste(value.length + t.length);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (can) onSend();
            }
            if (e.key === "Escape") (e.target as HTMLTextAreaElement).blur();
          }}
          className="block max-h-[220px] w-full resize-none bg-transparent px-4 pb-1 pt-3.5 text-[15px] placeholder:text-ink-faint focus:outline-none"
        />
        {(value.length > WARN_CHARS || offline) && (
          <p className={cn("px-4 pb-1 text-xs", tooLong || offline ? "text-danger" : "text-warn")} role="status">
            {offline ? "You’re offline — reconnect to send." : tooLong ? `Too long to send in one message (${value.length.toLocaleString()} / ${MAX_MESSAGE_CHARS.toLocaleString()}). Trim it, or build your context from it instead.` : `${value.length.toLocaleString()} / ${MAX_MESSAGE_CHARS.toLocaleString()} characters`}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-1.5 px-2.5 pb-2.5">
          {pill("personalContext", "Your context", <Sparkles className="size-3" />, "Use your life context and memories")}
          {pill("web", "Web", <Globe className="size-3" />, "Allow web research")}
          <div className="ml-auto flex shrink-0 items-center gap-2.5">
            {streaming ? (
              <button onClick={onStop} aria-label="Stop generating" title="Stop generating" className="grid size-9 place-items-center rounded-full bg-ink text-bg hover:opacity-85">
                <Square className="size-3.5 fill-current" />
              </button>
            ) : (
              <button onClick={() => onSend()} disabled={!can} aria-label="Send message" title={offline ? "You’re offline" : "Send (Enter)"} className="grid size-9 place-items-center rounded-full bg-accent text-accent-ink transition-opacity disabled:opacity-35">
                <ArrowUp className="size-4" />
              </button>
            )}
          </div>
        </div>
      </div>
      <p className="mt-2 text-center text-[11px] text-ink-faint">Saved by this installation. Storage encryption depends on deployment. Local mode uses Ollama; API mode sends messages and selected context to your provider. Configured search services see research queries. Shift+Enter for a new line.</p>
    </div>
  );
}
