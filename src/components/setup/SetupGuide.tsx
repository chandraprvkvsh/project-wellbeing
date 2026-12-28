"use client";
import { ArrowRight, BookOpen, Check, FolderOpen, ShieldCheck, Sparkles } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { SystemChecks } from "@/components/system/SystemChecks";
import { Button, Modal } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { suggestPrompts } from "@/lib/suggestions";

const STEP_KEY = "pw.setup.step";
const DISMISS_KEY = "pw.setup.dismissed";
const STEPS = ["Check", "About you", "Guidance", "Try it"] as const;

function readStep(): number {
  try {
    const n = Number(localStorage.getItem(STEP_KEY));
    return Number.isInteger(n) && n >= 0 && n < STEPS.length ? n : 0;
  } catch {
    return 0;
  }
}

/** Opens the welcome guide automatically once (until finished/dismissed); re-openable from Settings → Setup guide. */
export function SetupGuide() {
  const { status, refreshStatus, setupOpen, setSetupOpen, toast } = useApp();
  const pathname = usePathname();
  const router = useRouter();
  const [step, setStep] = useState(0);
  const autoShown = useRef(false);

  useEffect(() => setStep(readStep()), [setupOpen]);
  const go = useCallback((n: number) => {
    setStep(n);
    try {
      localStorage.setItem(STEP_KEY, String(n));
    } catch {
      /* ignore */
    }
  }, []);

  // auto-open on the home screen until the guide was finished or dismissed
  useEffect(() => {
    if (autoShown.current || !status || status.setup.completed || pathname !== "/") return;
    let dismissed = false;
    try {
      dismissed = localStorage.getItem(DISMISS_KEY) === "1";
    } catch {
      /* ignore */
    }
    autoShown.current = true;
    if (!dismissed) setSetupOpen(true);
  }, [status, pathname, setSetupOpen]);

  const close = () => {
    try {
      localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      /* ignore */
    }
    setSetupOpen(false);
  };

  const finish = async (then?: () => void) => {
    try {
      await api.post("/api/system/setup", { completed: true });
      try {
        localStorage.removeItem(STEP_KEY);
      } catch {
        /* ignore */
      }
      await refreshStatus();
      setSetupOpen(false);
      then?.();
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  };

  const prompts = suggestPrompts({ contextFilled: status?.context.docsWithContent ?? 0, memories: status?.context.memories ?? 0, knowledgeChunks: status?.knowledge.chunks ?? 0, messages: 0, webEnabled: true }, 6).filter((s) => s.kind === "prompt").slice(0, 4);

  return (
    <Modal
      open={setupOpen}
      onClose={close}
      title="Welcome to Project Wellbeing"
      wide
      footer={
        <>
          {step > 0 && <Button variant="ghost" onClick={() => go(step - 1)} className="mr-auto">Back</Button>}
          <Button variant="ghost" onClick={close}>Not now</Button>
          {step < STEPS.length - 1 ? (
            <Button variant="primary" onClick={() => go(step + 1)}>{step === 0 ? "Looks good" : "Next"} <ArrowRight className="size-4" /></Button>
          ) : (
            <Button variant="primary" onClick={() => finish()}><Check className="size-4" /> Finish setup</Button>
          )}
        </>
      }
    >
      <nav aria-label="Setup progress" className="mb-5 flex items-center gap-2">
        {STEPS.map((s, i) => (
          <button key={s} onClick={() => go(i)} aria-current={i === step ? "step" : undefined} className="group flex flex-1 flex-col gap-1.5 text-left">
            <span className={cn("h-1 rounded-full transition-colors", i <= step ? "bg-accent" : "bg-surface-3")} />
            <span className={cn("text-xs", i === step ? "font-medium text-ink" : "text-ink-faint group-hover:text-ink-soft")}>{i + 1}. {s}</span>
          </button>
        ))}
      </nav>

      {step === 0 && (
        <section aria-labelledby="setup-h0">
          <h3 id="setup-h0" className="font-display text-2xl">First, a quick check</h3>
          <p className="mt-1 text-sm text-ink-soft">A private room for thinking only works if everything behind it is healthy. Here’s what’s running.</p>
          <div className="mt-3"><SystemChecks status={status} /></div>
          <p className="mt-3 flex items-start gap-2 rounded-xl bg-accent-soft px-3.5 py-2.5 text-sm text-accent"><ShieldCheck className="mt-0.5 size-4 shrink-0" /> The optional secure stack encrypts storage while locked; the standard stack stores data without application encryption. Local mode uses Ollama; API mode sends messages and selected context to your provider. Research queries go to the search service selected by your provider. Use Lock vault when available and finished.</p>
        </section>
      )}
      {step === 1 && (
        <section aria-labelledby="setup-h1">
          <h3 id="setup-h1" className="font-display text-2xl">Tell me about yourself</h3>
          <p className="mt-1 text-sm text-ink-soft">The more I know, the less generic my advice is. Type or paste freely — there’s no questionnaire. I’ll sort what you say into twenty private documents (career, values, health, relationships…) and show you everything to approve <i>before</i> anything is kept.</p>
          <ul className="mt-4 space-y-2.5 text-sm">
            <li className="flex gap-2.5"><Sparkles className="mt-0.5 size-4 shrink-0 text-accent" /> <span>You can add to it any time; each change is versioned and reversible.</span></li>
          </ul>
          <div className="mt-5 flex flex-wrap gap-2">
            <Button variant="primary" onClick={() => { close(); router.push("/context/build"); }}>Start now — add context</Button>
            <Button onClick={() => go(2)}>Maybe later</Button>
          </div>
        </section>
      )}
      {step === 2 && (
        <section aria-labelledby="setup-h2">
          <h3 id="setup-h2" className="font-display text-2xl">Guidance skills and web research</h3>
          <p className="mt-3 text-sm text-ink-soft">Reviewed, general procedures help with life decisions, work, health questions, habits, relationships, money and checking a claim. The advisor researches the web for outside facts and cites its sources; the private-documents library is optional and off by default. Search may have its own provider budget, separate from the model.</p>
          <p className="mt-3 text-sm text-ink-soft">Your life context remains in editable Markdown files. Document RAG requires an explicitly configured embeddings provider and is off by default.</p>
          <Button className="mt-5" onClick={() => go(3)}>Continue</Button>
        </section>
      )}
      {step === 3 && (
        <section aria-labelledby="setup-h3">
          <h3 id="setup-h3" className="font-display text-2xl">Try asking something</h3>
          <p className="mt-1 text-sm text-ink-soft">I’ll combine web research, guidance skills and any context you added. Pick one to see how it feels.</p>
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            {prompts.map((p) => (
              <button key={p.id} onClick={() => finish(() => router.push(`/?ask=${encodeURIComponent(p.text)}`))} className="rounded-xl border border-line bg-surface px-4 py-3 text-left text-sm text-ink-soft transition-colors hover:border-line-strong hover:bg-surface-2 hover:text-ink">
                {p.text}
              </button>
            ))}
          </div>
          <p className="mt-4 text-xs text-ink-faint">You can reopen this guide any time from <Link href="/settings#general" onClick={close} className="underline">Settings → General</Link>.</p>
        </section>
      )}
    </Modal>
  );
}
