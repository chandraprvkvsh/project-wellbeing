"use client";
import { StoryArchive } from "./StoryArchive";
import { History, Mic, Pencil, Sparkles, Wand2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useApp } from "@/components/AppProvider";
import dynamic from "next/dynamic";
import { SimpleMarkdown } from "@/components/context/ContextEditor";
import { Badge, Button, Card, EmptyState, Notice, Progress, Segmented, Spinner, SkeletonList } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { completeness, topicNudge, topicPrompt } from "@/lib/context-topics";
import { bodyPreview, pct, timeAgo } from "@/lib/format";
import type { AdvicePreferencesDTO, ListContextResponse, ProfileSummaryDTO } from "@/shared/api";
import { CONTEXT_DOC_SLUGS, CONTEXT_DOC_TITLES, type ContextDocDTO, type ContextDocSlug } from "@/shared/types";

// the editor (markdown, diff, history) is only needed once someone opens a card
const ContextEditorModal = dynamic(() => import("@/components/context/ContextEditor").then((m) => m.ContextEditorModal), { ssr: false });

export function ContextOverview({ initialDoc }: { initialDoc?: ContextDocSlug | null }) {
  const { toast } = useApp();
  const [docs, setDocs] = useState<ContextDocDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ slug: ContextDocSlug; tab: "edit" | "history" } | null>(initialDoc ? { slug: initialDoc, tab: "edit" } : null);
  const [regen, setRegen] = useState<ContextDocSlug | null>(null);

  const load = useCallback(async () => {
    try {
      setDocs((await api.get<ListContextResponse>("/api/context")).docs);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const regenerate = async (slug: ContextDocSlug) => {
    setRegen(slug);
    try {
      await api.post(`/api/context/${slug}/regenerate`);
      toast(`${CONTEXT_DOC_TITLES[slug]} regenerated — saved as a new version.`, "success");
      await load();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setRegen(null);
    }
  };

  const bySlug = new Map(docs?.map((d) => [d.slug, d]));
  const filled = docs?.filter((d) => bodyPreview(d.content, CONTEXT_DOC_TITLES[d.slug]).length > 0).length ?? 0;

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="font-display text-3xl">Your life context</h2>
          <p className="mt-1 max-w-xl text-sm text-ink-soft">Twenty Markdown documents that describe you. They live in <code>data/context</code>, are versioned on every change, and only the relevant parts are shared with the model for each question.</p>
        </div>
        <Link href="/context/build" className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-sm font-medium text-accent-ink hover:opacity-90"><Sparkles className="size-4" /> Build My Life Context</Link>
      </div>

      <div className="grid gap-4 lg:grid-cols-[1.4fr_1fr]">
        <ProfileCard />
        <AdvicePrefs />
      </div>

      {error && <Notice tone="danger">{error}</Notice>}
      {!docs && !error && <SkeletonList rows={6} className="grid gap-4 space-y-0 sm:grid-cols-2 xl:grid-cols-3" />}
      <StoryArchive />
      {docs && filled === 0 && (
        <EmptyState title="Nothing here yet" action={<Link href="/context/build" className="text-sm text-accent underline">Tell me about yourself →</Link>}>
          Start by telling me about yourself in your own words — or fill in any document below by hand.
        </EmptyState>
      )}
      {docs && (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {CONTEXT_DOC_SLUGS.map((slug) => {
            const d = bySlug.get(slug);
            if (!d) return null;
            const preview = bodyPreview(d.content, CONTEXT_DOC_TITLES[slug], 260);
            const empty = !preview;
            return (
              <Card key={slug} className="flex flex-col p-4">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="font-display text-lg leading-tight">{CONTEXT_DOC_TITLES[slug]}</h3>
                  <span className="text-xs text-ink-faint">v{d.version}</span>
                </div>
                <div className="mt-2 flex-1">
                  {empty ? (
                    <>
                      <p className="font-display text-[15px] leading-snug">{topicPrompt(slug)}</p>
                      <p className="mt-1 text-xs text-ink-faint">Anything about {topicNudge(slug)}.</p>
                    </>
                  ) : (
                    <>
                      <div className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">Current understanding</div>
                      <p className="mt-0.5 line-clamp-4 text-sm text-ink-soft">{preview}</p>
                    </>
                  )}
                </div>
                <div className="mt-3 space-y-1.5 text-xs text-ink-faint">
                  <div className="flex items-center gap-2" title="How much has been written here — a rough guide, not a score">
                    <span className="w-20 shrink-0">Completeness</span>
                    <Progress value={completeness(d.content)} label={`${CONTEXT_DOC_TITLES[slug]} completeness`} className="flex-1" />
                    <span className="w-9 text-right tabular-nums">{Math.round(completeness(d.content) * 100)}%</span>
                  </div>
                  {!empty && (
                    <div className="flex items-center gap-2" title="How sure the evidence behind this is">
                      <span className="w-20 shrink-0">Confidence</span>
                      <Progress value={d.confidence ?? 0} label={`${CONTEXT_DOC_TITLES[slug]} confidence`} className="flex-1" />
                      <span className="w-9 text-right tabular-nums">{pct(d.confidence)}</span>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span>Evidence: {d.evidenceCount}</span>
                    <span>· Last updated {d.version > 0 ? timeAgo(d.updatedAt) : "—"}</span>
                    {d.generatedFromConversations && <Badge tone="accent">from conversations</Badge>}
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {empty && <Link href={`/context/build?topic=${slug}`} className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-2.5 text-[13px] font-medium text-accent-ink hover:opacity-90 [@media(pointer:coarse)]:min-h-10"><Mic className="size-3.5" /> Tell me</Link>}
                  <Button size="sm" onClick={() => setEditing({ slug, tab: "edit" })}><Pencil className="size-3.5" /> {empty ? "Write it" : "Edit"}</Button>
                  {!empty && <Button size="sm" onClick={() => regenerate(slug)} loading={regen === slug} disabled={regen !== null && regen !== slug}><Wand2 className="size-3.5" /> Regenerate</Button>}
                  {!empty && <Button size="sm" variant="ghost" onClick={() => setEditing({ slug, tab: "history" })}><History className="size-3.5" /> History</Button>}
                </div>
              </Card>
            );
          })}
        </div>
      )}
      <ContextEditorModal key={editing ? `${editing.slug}-${editing.tab}` : "none"} slug={editing?.slug ?? null} initialTab={editing?.tab} title={editing ? CONTEXT_DOC_TITLES[editing.slug] : ""} onClose={() => setEditing(null)} onChanged={() => load()} />
    </div>
  );
}

function ProfileCard() {
  const { toast } = useApp();
  const [data, setData] = useState<ProfileSummaryDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get<ProfileSummaryDTO>("/api/context/profile").then(setData).catch((e) => setError(errorMessage(e)));
  }, []);
  const regenerate = async () => {
    setBusy(true);
    try {
      setData(await api.post<ProfileSummaryDTO>("/api/context/profile/regenerate"));
      setError(null);
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };
  const p = data?.profile;
  return (
    <Card className="p-5">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="font-display text-lg">Profile summary</h3>
          <p className="text-xs text-ink-faint">{p ? `Generated ${timeAgo(p.generatedAt)} from ${p.basedOn.memories} memories and ${p.basedOn.docVersions} document versions` : "Generated from your context — never hard-coded."}</p>
        </div>
        <Button size="sm" onClick={regenerate} loading={busy}><Wand2 className="size-3.5" /> {p ? "Regenerate" : "Generate"}</Button>
      </div>
      {error && <Notice tone="danger" className="mt-3">{error}</Notice>}
      {!data && !error && <div className="py-6"><Spinner /></div>}
      {data && !p && <p className="mt-3 text-sm text-ink-soft">No profile yet. Once you’ve added some context, generate a summary of who you are, what matters to you and how you make decisions.</p>}
      {p && (
        <div className="mt-3 grid gap-x-6 gap-y-3 md:grid-cols-2">
          {p.sections.map((s) => (
            <div key={s.heading}>
              <h4 className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">{s.heading}</h4>
              <div className="text-sm [&_.answer]:font-sans [&_.answer]:text-sm [&_.answer]:leading-relaxed [&_.answer_p]:my-1"><SimpleMarkdown>{s.body}</SimpleMarkdown></div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

const PREF_ROWS: Array<{ key: keyof AdvicePreferencesDTO; label: string; options: Array<{ value: string; label: string }> }> = [
  { key: "directness", label: "Tone", options: [{ value: "direct", label: "Direct" }, { value: "balanced", label: "Balanced" }, { value: "gentle", label: "Gentle" }] },
  { key: "length", label: "Length", options: [{ value: "concise", label: "Concise" }, { value: "balanced", label: "Balanced" }, { value: "detailed", label: "Detailed" }] },
  { key: "stance", label: "Stance", options: [{ value: "challenge", label: "Challenge me" }, { value: "balanced", label: "Balanced" }, { value: "reassure", label: "Reassure me" }] },
  { key: "style", label: "Style", options: [{ value: "practical", label: "Practical" }, { value: "balanced", label: "Balanced" }, { value: "philosophical", label: "Philosophical" }] },
  { key: "evidence", label: "Reasoning", options: [{ value: "evidence_heavy", label: "Evidence-heavy" }, { value: "balanced", label: "Balanced" }, { value: "intuitive", label: "Intuitive" }] },
  { key: "horizon", label: "Horizon", options: [{ value: "short_term", label: "Short-term" }, { value: "balanced", label: "Balanced" }, { value: "long_term", label: "Long-term" }] },
];

function AdvicePrefs() {
  const { toast } = useApp();
  const [prefs, setPrefs] = useState<AdvicePreferencesDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.get<AdvicePreferencesDTO>("/api/preferences/advice").then(setPrefs).catch((e) => setError(errorMessage(e)));
  }, []);
  const change = async (key: keyof AdvicePreferencesDTO, value: string) => {
    if (!prefs) return;
    const prev = prefs;
    setPrefs({ ...prefs, [key]: value } as AdvicePreferencesDTO);
    try {
      setPrefs(await api.put<AdvicePreferencesDTO>("/api/preferences/advice", { [key]: value }));
    } catch (e) {
      setPrefs(prev);
      toast(errorMessage(e), "error");
    }
  };
  return (
    <Card className="p-5">
      <h3 className="font-display text-lg">How I should advise you</h3>
      <p className="text-xs text-ink-faint">These shape every answer and are saved into <code>preferences.md</code>.</p>
      {error && <Notice tone="danger" className="mt-3">{error}</Notice>}
      {!prefs && !error && <div className="py-6"><Spinner /></div>}
      {prefs && (
        <div className="mt-3 space-y-2.5">
          {PREF_ROWS.map((r) => (
            <div key={r.key} className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm text-ink-soft">{r.label}</span>
              <Segmented label={r.label} value={prefs[r.key]} options={r.options} onChange={(v) => change(r.key, v)} />
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
