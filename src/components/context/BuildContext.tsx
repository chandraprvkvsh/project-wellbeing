"use client";
import { sensitiveStorage } from "@/lib/private-storage";
import { Check, FileUp, Pencil, Sparkles, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { Badge, Button, Card, FieldLabel, Notice, Spinner, inputCls } from "@/components/ui";
import { api, errorMessage, qs } from "@/lib/api";
import { cn } from "@/lib/cn";
import { topicNoun, topicNudge } from "@/lib/context-topics";
import { pct } from "@/lib/format";
import { streamInterview } from "@/lib/sse";
import type { CommitCandidatesResponse } from "@/shared/api";
import { CONTEXT_DOC_SLUGS, CONTEXT_DOC_TITLES, type ContextCandidateDTO, type ContextDocSlug } from "@/shared/types";

type Step = "write" | "processing" | "review" | "done";

const DRAFT_KEY = "pw.context.draft";
const readDraft = (): string => {
  try {
    return sensitiveStorage().getItem(DRAFT_KEY) ?? "";
  } catch {
    return "";
  }
};
const writeDraft = (v: string) => {
  try {
    if (v) sensitiveStorage().setItem(DRAFT_KEY, v);
    else sensitiveStorage().removeItem(DRAFT_KEY);
  } catch {
    /* storage unavailable: the draft just isn't persisted */
  }
};

export function BuildContext({ resumeBatch, topic }: { resumeBatch?: string | null; topic?: ContextDocSlug | null }) {
  const { toast, refreshStatus } = useApp();
  const [step, setStep] = useState<Step>(resumeBatch ? "processing" : "write");
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [batchId, setBatchId] = useState<string | null>(resumeBatch ?? null);
  const [candidates, setCandidates] = useState<ContextCandidateDTO[]>([]);
  const [summary, setSummary] = useState("");
  const [original, setOriginal] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [committing, setCommitting] = useState(false);
  const [result, setResult] = useState<CommitCandidatesResponse | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // The narrative lives in a ref too, so text that arrives from dictation chunks (or right after "stop") is never stale.
  const textRef = useRef("");
  const [restored, setRestored] = useState<number | null>(null);
  const setNarrative = useCallback((v: string) => {
    textRef.current = v;
    setText(v);
  }, []);
  // Restore an unsaved draft after a refresh / crash (long dictation sessions must never be lost).
  useEffect(() => {
    const d = readDraft();
    if (d.trim() && !textRef.current) {
      setNarrative(d);
      setRestored(d.trim().split(/\s+/).length);
    }
  }, [setNarrative]);
  useEffect(() => {
    const t = setTimeout(() => writeDraft(text), 500);
    return () => clearTimeout(t);
  }, [text]);


  useEffect(() => {
    if (step !== "processing") return;
    const t0 = Date.now();
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(t);
  }, [step]);

  // resume a previous review session (?batch=…)
  useEffect(() => {
    if (!resumeBatch) return;
    api
      .get<{ candidates: ContextCandidateDTO[] }>(`/api/context/candidates${qs({ batchId: resumeBatch })}`)
      .then((r) => {
        setCandidates(r.candidates);
        setSummary(`${r.candidates.length} pieces of context are waiting for your review.`);
        setStep(r.candidates.length ? "review" : "write");
      })
      .catch((e) => {
        setError(errorMessage(e));
        setStep("write");
      });
  }, [resumeBatch]);

  const words = useMemo(() => (text.trim() ? text.trim().split(/\s+/).length : 0), [text]);

  const loadFile = async (f: File | undefined) => {
    if (!f) return;
    if (!/\.(txt|md|markdown)$/i.test(f.name)) return toast("Please choose a .txt or .md file.", "error");
    const content = await f.text();
    setNarrative(textRef.current ? `${textRef.current}\n\n${content}` : content);
  };

  const submit = async (override?: string) => {
    const narrative = override ?? textRef.current;
    setError(null);
    setStep("processing");
    setElapsed(0);
    try {
      const r = await streamInterview(narrative);
      setBatchId(r.batchId);
      setCandidates(r.candidates);
      setSummary(r.summary);
      window.history.replaceState(null, "", `/context/build?batch=${r.batchId}`);
      setStep("review");
    } catch (e) {
      setError(errorMessage(e));
      setStep("write");
    }
  };

  // Every server-side change to a candidate is chained here, so "Commit" can wait for all of them. Without this,
  // clicking Commit right after "Approve all" could race the in-flight PATCHes and silently leave approved items out.
  const syncRef = useRef<Promise<unknown>>(Promise.resolve());
  const enqueueSync = <T,>(job: () => Promise<T>): Promise<T> => {
    const run = syncRef.current.then(job, job);
    syncRef.current = run.catch(() => undefined);
    return run;
  };

  const setStatus = useCallback(
    async (ids: string[], status: ContextCandidateDTO["status"]) => {
      const prev = candidates;
      setCandidates((cs) => cs.map((c) => (ids.includes(c.id) ? { ...c, status } : c)));
      try {
        await enqueueSync(async () => {
          // small concurrency window so bulk actions stay snappy without hammering the server
          for (let i = 0; i < ids.length; i += 6) await Promise.all(ids.slice(i, i + 6).map((id) => api.patch(`/api/context/candidates/${id}`, { status })));
        });
      } catch (e) {
        setCandidates(prev);
        toast(errorMessage(e), "error");
      }
    },
    [candidates, toast],
  );
  const edit = async (id: string, patch: { statement?: string; category?: ContextDocSlug }) => {
    try {
      const updated = await enqueueSync(() => api.patch<ContextCandidateDTO>(`/api/context/candidates/${id}`, patch));
      setCandidates((cs) => cs.map((c) => (c.id === id ? { ...c, ...updated } : c)));
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  };

  const commit = async () => {
    if (!batchId) return;
    setCommitting(true);
    try {
      await syncRef.current; // make sure every approve/reject/edit has reached the server first
      setResult(await api.post<CommitCandidatesResponse>("/api/context/candidates/commit", { batchId }));
      void refreshStatus();
      setNarrative("");
      writeDraft("");
      setStep("done");
      window.history.replaceState(null, "", "/context/build");
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setCommitting(false);
    }
  };

  const approved = candidates.filter((c) => c.status === "approved").length;
  const rejected = candidates.filter((c) => c.status === "rejected").length;
  const pending = candidates.length - approved - rejected;
  const areas = new Set(candidates.map((c) => c.category)).size;

  if (step === "write")
    return (
      <div className="mx-auto w-full max-w-3xl px-4 py-10 sm:px-6">
        <h2 className="font-display text-4xl">{topic ? `Tell me about ${topicNoun(topic)}.` : "Tell me about yourself."}</h2>
        {topic && <p className="mt-2 max-w-xl rounded-xl bg-accent-soft px-3.5 py-2.5 text-sm text-accent">A good place to start: {topicNudge(topic)}. Say whatever comes — I’ll file anything else where it belongs.</p>}
        <p className="mt-3 max-w-xl text-ink-soft">Write or paste as much as you like — your story, your work, what you want, what’s hard right now, how you make decisions. You’ll review extracted facts before they become life context. Your submitted story is also saved in your private archive. Very long stories may need several sessions.</p>
        {error && <Notice tone="danger" className="mt-5">{error}</Notice>}
        {restored !== null && (
          <Notice tone="info" className="mt-5" onClose={() => setRestored(null)}>
            Restored your unsaved draft ({restored.toLocaleString()} words).{" "}
            <button type="button" className="underline underline-offset-2" onClick={() => { setNarrative(""); writeDraft(""); setRestored(null); }}>Start over instead</button>
          </Notice>
        )}
        <div className="mt-6">
          <FieldLabel hint={`${words.toLocaleString()} words`}>Your narrative</FieldLabel>
          <textarea
            aria-label="Your narrative"
            value={text}
            onChange={(e) => setNarrative(e.target.value)}
            placeholder="I want to tell you everything about myself… (you can use your system dictation here)"
            className={cn(inputCls, "min-h-[46vh] resize-y font-display text-base leading-relaxed")}
          />
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button variant="primary" onClick={() => void submit()} disabled={text.trim().length < 40}><Sparkles className="size-4" /> Find what matters</Button>
          <input ref={fileRef} type="file" accept=".txt,.md,.markdown,text/plain,text/markdown" className="hidden" onChange={(e) => { loadFile(e.target.files?.[0]); e.target.value = ""; }} />
          <Button onClick={() => fileRef.current?.click()}><FileUp className="size-4" /> Add a .txt / .md file</Button>
          <span className="text-xs text-ink-faint">{text.trim().length < 40 ? "Write at least a few sentences." : "Your text is sent to the AI model only for extraction. Use your system speech-to-text to enter text; this app does not record audio."}</span>
        </div>
        <p className="mt-8 text-xs text-ink-faint">Nothing is saved to your life context until you approve it on the next screen. Statements are labelled fact, preference, goal, belief, inference, hypothesis or temporary state — an inference is never presented as a fact.</p>
      </div>
    );

  if (step === "processing")
    return (
      <div className="mx-auto grid min-h-[60vh] max-w-md place-items-center px-6 text-center">
        <div>
          <Spinner className="mx-auto size-8" />
          <h2 className="mt-5 font-display text-2xl">Reading carefully…</h2>
          <p className="mt-2 text-sm text-ink-soft">I’m segmenting your story and separating facts from preferences, goals, patterns and uncertainties. Long narratives can take a few minutes.</p>
          <p className="mt-3 text-xs tabular-nums text-ink-faint">{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}</p>
        </div>
      </div>
    );

  if (step === "done" && result)
    return (
      <div className="mx-auto w-full max-w-2xl px-4 py-12 text-center sm:px-6">
        <div className="mx-auto grid size-12 place-items-center rounded-full bg-accent-soft text-accent"><Check className="size-6" /></div>
        <h2 className="mt-4 font-display text-3xl">Context saved</h2>
        <p className="mt-2 text-ink-soft">{result.committed} approved {result.committed === 1 ? "statement" : "statements"} committed · {result.memories} long-term {result.memories === 1 ? "memory" : "memories"} created.</p>
        <ul className="mx-auto mt-6 max-w-md space-y-1.5 text-left">
          {result.docs.map((d) => (
            <li key={d.slug} className="flex items-center justify-between rounded-lg border border-line bg-surface px-3 py-2 text-sm">
              <Link href={`/context?doc=${d.slug}`} className="text-accent hover:underline">{CONTEXT_DOC_TITLES[d.slug]}</Link>
              <Badge tone="accent">new version v{d.version}</Badge>
            </li>
          ))}
        </ul>
        <div className="mt-8 flex justify-center gap-2">
          <Link href="/context" className="inline-flex h-9 items-center rounded-lg bg-accent px-3.5 text-sm font-medium text-accent-ink">View my life context</Link>
          <Button onClick={() => { setNarrative(""); setCandidates([]); setResult(null); setBatchId(null); setStep("write"); }}>Add more</Button>
        </div>
      </div>
    );

  // ---- review ------------------------------------------------------------------------------
  const grouped = CONTEXT_DOC_SLUGS.map((slug) => ({ slug, items: candidates.filter((c) => c.category === slug) })).filter((g) => g.items.length);
  const inferential = (c: ContextCandidateDTO) => c.kind === "INFERENCE" || c.kind === "HYPOTHESIS";
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-8 sm:px-6">
      <h2 className="font-display text-3xl">{summary || `I found ${candidates.length} pieces of long-term context across ${areas} areas.`}</h2>
      <p className="mt-2 text-sm text-ink-soft">Review each statement. Approve what’s true and worth keeping, edit what’s slightly off, reject the rest. Only approved items are committed.</p>

      {batchId && <div className="mt-3">
        <Button size="sm" variant="ghost" onClick={async () => {
          if (original !== null) { setOriginal(null); return; }
          try { const source = await api.get<{ text: string }>(`/api/context/narratives/${batchId}`); setOriginal(source.text); }
          catch { setOriginal('The original story is unavailable for this older interview.'); }
        }}>{original === null ? 'View original story' : 'Hide original story'}</Button>
        {original !== null && <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-lg border border-line p-4 font-sans text-sm">{original}</pre>}
      </div>}

      <div className="sticky top-0 z-10 -mx-2 mt-4 flex flex-wrap items-center gap-2 rounded-xl border border-line bg-bg/95 px-3 py-2 backdrop-blur">
        <span className="text-sm"><b>{approved}</b> approved · <b>{rejected}</b> rejected · <b>{pending}</b> to review</span>
        <div className="ml-auto flex flex-wrap gap-1.5">
          <Button size="sm" onClick={() => setStatus(candidates.filter((c) => c.confidence >= 0.8 && !inferential(c) && c.status === "pending").map((c) => c.id), "approved")}>Approve high-confidence facts</Button>
          <Button size="sm" onClick={() => setStatus(candidates.filter((c) => c.status === "pending").map((c) => c.id), "approved")}>Approve all</Button>
          <Button size="sm" onClick={() => setStatus(candidates.filter((c) => inferential(c) && c.status !== "rejected").map((c) => c.id), "rejected")}>Reject inferences</Button>
          <Button size="sm" variant="ghost" onClick={() => setStatus(candidates.filter((c) => c.status !== "pending").map((c) => c.id), "pending")}>Reset</Button>
          <Button size="sm" variant="primary" onClick={commit} loading={committing} disabled={approved === 0}>Commit {approved} approved</Button>
        </div>
      </div>

      <div className="mt-5 space-y-6">
        {grouped.map(({ slug, items }) => (
          <section key={slug}>
            <h3 className="mb-2 flex items-center gap-2 font-display text-lg">{CONTEXT_DOC_TITLES[slug]} <span className="text-sm text-ink-faint">{items.length}</span></h3>
            <ul className="space-y-2">
              {items.map((c) => (
                <CandidateRow key={c.id} c={c} onStatus={(s) => setStatus([c.id], s)} onEdit={(p) => edit(c.id, p)} />
              ))}
            </ul>
          </section>
        ))}
        {candidates.length === 0 && <Card className="p-8 text-center text-sm text-ink-soft">Nothing durable was found in that text. Try adding more detail about your work, values, goals and habits.</Card>}
      </div>
    </div>
  );
}

function CandidateRow({ c, onStatus, onEdit }: { c: ContextCandidateDTO; onStatus: (s: ContextCandidateDTO["status"]) => void; onEdit: (p: { statement?: string; category?: ContextDocSlug }) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(c.statement);
  const [showSrc, setShowSrc] = useState(false);
  const weak = c.kind === "INFERENCE" || c.kind === "HYPOTHESIS";
  return (
    <li className={cn("rounded-xl border bg-surface p-3.5 transition-colors", c.status === "approved" && "border-accent/50 bg-accent-soft/40", c.status === "rejected" && "opacity-55", c.status === "pending" && "border-line")}>
      {editing ? (
        <div className="space-y-2">
          <textarea aria-label="Edit statement" value={text} onChange={(e) => setText(e.target.value)} rows={2} className={inputCls} />
          <div className="flex items-center gap-2">
            <select aria-label="Category" value={c.category} onChange={(e) => onEdit({ category: e.target.value as ContextDocSlug })} className={cn(inputCls, "w-auto py-1")}>
              {CONTEXT_DOC_SLUGS.map((s) => <option key={s} value={s}>{CONTEXT_DOC_TITLES[s]}</option>)}
            </select>
            <Button size="sm" variant="primary" onClick={() => { onEdit({ statement: text.trim() }); setEditing(false); }}>Save</Button>
            <Button size="sm" variant="ghost" onClick={() => { setText(c.statement); setEditing(false); }}>Cancel</Button>
          </div>
        </div>
      ) : (
        <p className={cn("text-[15px]", c.status === "rejected" && "line-through")}>{c.statement}</p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <Badge tone={weak ? "warn" : c.kind === "FACT" ? "local" : "neutral"} title={weak ? "An inference or hypothesis — not established as fact" : undefined}>{c.kind.toLowerCase().replace("_", " ")}</Badge>
        <Badge>{c.permanence.replace("_", " ")}</Badge>
        <Badge tone={c.confidence >= 0.8 ? "accent" : c.confidence < 0.5 ? "warn" : "neutral"}>{pct(c.confidence)} confidence</Badge>
        {c.sourceExcerpt && <button onClick={() => setShowSrc((s) => !s)} className="text-xs text-ink-faint underline underline-offset-2 hover:text-ink">{showSrc ? "hide" : "show"} source</button>}
        <div className="ml-auto flex gap-1">
          <Button size="sm" variant={c.status === "approved" ? "primary" : "secondary"} aria-pressed={c.status === "approved"} onClick={() => onStatus(c.status === "approved" ? "pending" : "approved")}><Check className="size-3.5" /> Approve</Button>
          <Button size="sm" variant={c.status === "rejected" ? "danger" : "secondary"} aria-pressed={c.status === "rejected"} onClick={() => onStatus(c.status === "rejected" ? "pending" : "rejected")}><X className="size-3.5" /> Reject</Button>
          <Button size="sm" variant="ghost" onClick={() => setEditing((e) => !e)} aria-label="Edit statement"><Pencil className="size-3.5" /></Button>
        </div>
      </div>
      {c.uncertainty && <p className="mt-2 rounded-lg bg-warn-soft px-2.5 py-1.5 text-xs text-warn">Uncertainty: {c.uncertainty}</p>}
      {showSrc && c.sourceExcerpt && <blockquote className="mt-2 border-l-2 border-line pl-3 text-xs italic text-ink-soft">“{c.sourceExcerpt}”</blockquote>}
    </li>
  );
}
