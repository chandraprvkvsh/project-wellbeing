"use client";
import { ArrowRight, BookOpen, Check, Circle, Globe, Sparkles, Upload, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { Segmented } from "@/components/ui";
import { cn } from "@/lib/cn";
import { gettingStarted, suggestPrompts } from "@/lib/suggestions";
import type { Toggles } from "@/components/chat/Composer";

const HIDE_KEY = "pw.checklist.hidden";

function greeting(d = new Date()): string {
  const h = d.getHours();
  return h < 5 ? "Still up?" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

/** The empty-chat screen: a calm greeting, what's active, a getting-started checklist and prompts that fit where you are. */
export function HomeScreen({ toggles, onPick }: { toggles: Toggles; onPick: (text: string) => void }) {
  const { status, settings, updateSettings, setSetupOpen } = useApp();
  const [hello, setHello] = useState("");
  const [hidden, setHidden] = useState(true);
  useEffect(() => {
    setHello(greeting());
    try {
      setHidden(localStorage.getItem(HIDE_KEY) === "1");
    } catch {
      setHidden(false);
    }
  }, []);

  const state = useMemo(
    () => ({ contextFilled: status?.context.docsWithContent ?? 0, memories: status?.context.memories ?? 0, knowledgeChunks: status?.knowledge.chunks ?? 0, messages: status?.chat.messages ?? 0, webEnabled: toggles.web }),
    [status, toggles.web],
  );
  const suggestions = useMemo(() => suggestPrompts(state), [state]);
  const checklist = useMemo(() => gettingStarted({ keyConfigured: status?.openai.configured ?? true, contextFilled: state.contextFilled, knowledgeChunks: state.knowledgeChunks, messages: state.messages }), [status, state]);
  const activeChecklist = checklist;
  const remaining = activeChecklist.filter((c) => !c.done).length;
  const showChecklist = !!status && remaining > 0 && !hidden;

  const chip = (on: boolean, icon: React.ReactNode, label: string, detail: string, tip: string) => (
    <span title={tip} className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs", on ? "border-accent/30 bg-accent-soft text-accent" : "border-line text-ink-faint line-through decoration-ink-faint/50")}>
      {icon}
      <span className="font-medium">{label}</span>
      <span className="hidden sm:inline">{on ? detail : "off"}</span>
    </span>
  );

  return (
    <div className="mx-auto max-w-2xl pt-[2vh] text-center sm:pt-[5vh]" data-testid="home-screen">
      <div aria-hidden className="mx-auto mb-5 grid size-16 max-sm:hidden place-items-center rounded-full border border-line-strong"><div className="size-9 rounded-full bg-accent shadow-[0_0_36px_4px_var(--accent-soft)]" /></div>
      {hello && <p className="text-sm font-medium text-accent">{hello}</p>}
      <h2 className="mt-1 font-display text-3xl sm:text-4xl">What’s on your mind?</h2>
      <p className="mx-auto mt-3 max-w-md text-ink-soft">A private room for thinking. I draw on what you’ve told me, reviewed guidance skills and — when it helps — the web.</p>

      <div className="mt-4 flex flex-wrap items-center justify-center gap-2" aria-label="Sources in use">
        {chip(toggles.personalContext, <Sparkles className="size-3" />, "Your context", state.contextFilled ? `${state.contextFilled} of 20 documents` : "not built yet", "Your private life-context documents — only the parts relevant to a question are shared with the model")}
        {chip(toggles.web, <Globe className="size-3" />, "Web research", settings?.researchDepth === "deep" ? "deep" : settings?.researchDepth === "quick" ? "quick" : "auto", "Searches the web only when a question needs current facts")}
      </div>

      {showChecklist && (
        <section aria-labelledby="gs-h" className="mx-auto mt-5 max-w-xl rounded-[14px] border border-line bg-surface px-4 py-3.5 text-left shadow-sm">
          <div className="flex items-center justify-between gap-2">
            <h3 id="gs-h" className="text-[13px] font-medium">Getting started <span className="ml-1 font-normal text-ink-faint">{activeChecklist.length - remaining} of {activeChecklist.length}</span></h3>
            <div className="flex items-center gap-0.5">
              <button onClick={() => setSetupOpen(true)} className="rounded-md px-2 py-1 text-xs text-ink-soft hover:bg-surface-2">Setup guide</button>
              <button
                aria-label="Hide checklist"
                onClick={() => {
                  setHidden(true);
                  try {
                    localStorage.setItem(HIDE_KEY, "1");
                  } catch {
                    /* ignore */
                  }
                }}
                className="rounded-md p-1 text-ink-faint hover:bg-surface-2 hover:text-ink"
              >
                <X className="size-3.5" />
              </button>
            </div>
          </div>
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {activeChecklist.map((c) => {
              const inner = (
                <>
                  {c.done ? <Check className="size-3.5 text-local" aria-label="Done" /> : <Circle className="size-3.5 text-ink-faint" aria-label="To do" />}
                  {c.label}
                  {!c.done && c.href && <ArrowRight className="size-3" aria-hidden />}
                </>
              );
              const cls = cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs", c.done ? "border-line text-ink-faint" : "border-line-strong text-ink-soft");
              return (
                <li key={c.id}>
                  {c.href && !c.done ? <Link href={c.href} title={c.hint} className={cn(cls, "hover:border-accent hover:text-accent")}>{inner}</Link> : <span title={c.hint} className={cls}>{inner}</span>}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <div className="mx-auto mt-5 grid max-w-xl gap-2 sm:grid-cols-2" aria-label="Suggestions">
        {suggestions.map((s) =>
          s.kind === "action" ? (
            <Link key={s.id} href={s.href ?? "/"} className="rounded-xl border border-accent/40 bg-accent-soft px-4 py-3 text-left text-sm text-accent transition-colors hover:border-accent sm:col-span-2">
              <span className="font-medium">{s.text}</span> <ArrowRight className="inline size-3.5" aria-hidden />
              {s.hint && <span className="mt-0.5 block text-xs">{s.hint}</span>}
            </Link>
          ) : (
            <button key={s.id} onClick={() => onPick(s.text)} className="rounded-[14px] border border-line bg-surface px-4 py-3.5 text-left text-sm text-ink shadow-sm transition-colors hover:border-accent hover:bg-surface-2 hover:text-ink">
              {s.text}
            </button>
          ),
        )}
      </div>

      <div className="mt-5 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-sm text-ink-soft">
        {toggles.web && settings && (
          <span className="inline-flex items-center gap-2"><span className="text-xs text-ink-faint">Research</span>
            <Segmented label="Research depth" value={settings.researchDepth ?? "auto"} options={[{ value: "auto", label: "Auto" }, { value: "quick", label: "Quick" }, { value: "deep", label: "Deep" }]} onChange={(v) => updateSettings({ researchDepth: v })} />
          </span>
        )}
      </div>
    </div>
  );
}
