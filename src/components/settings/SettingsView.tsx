"use client";
import { Download, HardDrive, Lock, Search, ShieldCheck, Trash2, Upload } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useApp } from "@/components/AppProvider";
import { SystemChecks } from "@/components/system/SystemChecks";
import { ProviderKey } from './ProviderKey';
import { Badge, Button, Card, Modal, Notice, Segmented, Skeleton, Switch, inputCls } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { bytes, formatDateTime } from "@/lib/format";
import type { EmbeddingScopeRequest, ImportResponse, PromptDTO, SettingsDTO } from "@/shared/api";

// ---------------------------------------------------------------- layout primitives ------------------------------------
interface RowText {
  label: string;
  hint?: string;
}
const T = {
  theme: { label: "Theme", hint: "Light, dark, or follow your computer" },
  showSources: { label: "Show sources under answers", hint: "Collapsible source cards and citations" },
  setupGuide: { label: "Setup guide", hint: "Reopen the welcome walkthrough: connection check, your context, knowledge" },
  timezone: { label: "Time zone", hint: "Sent with each question so “today” and “tomorrow” are right for you" },
  model: { label: "Model", hint: "A model supported by your deployment. Choose a model supported by the configured endpoint." },
  effort: { label: "Reasoning effort", hint: "Optional reasoning settings depend on the configured adapter and model" },
  depth: { label: "Research depth", hint: "Deep runs several searches and checks gaps; Quick is a lighter check. New remote vaults default to Deep. Auto also uses Deep for required research with remote models." },
  personal: { label: "Personal context", hint: "Use your life context documents (only the relevant parts)" },
  rag: { label: "Private documents library (optional)", hint: "Off by default. When on, answers can also draw on documents you uploaded (requires the OpenAI adapter and embeddings). Web research and skills work without it." },
  web: { label: "Web research", hint: "The advisor's core: research the web for outside facts and cite sources. Sends minimized queries through the bundled SearXNG service (or the provider's hosted search) to internet search engines." },
  memory: { label: "Memory", hint: "Retrieve and learn memories from conversations" },
  autosave: { label: "Save memories automatically", hint: "Only high-confidence, stable, non-sensitive facts. Everything else asks you first." },
  debug: { label: "Debug mode", hint: "Show the full retrieval trace (scores, candidates, tools) for each answer" },
  candidates: { label: "Retrieval candidates", hint: "How many passages to fetch before reranking (5–200)" },
  rerank: { label: "Reranking candidates", hint: "How many of those the reranker scores (3–100)" },
  passages: { label: "Context passages", hint: "How many passages reach the model (1–30)" },
} satisfies Record<string, RowText>;

const GROUPS = [
  { id: "general", label: "General", blurb: "Look, feel and first-run help.", keywords: "theme dark light appearance sources setup guide walkthrough time zone timezone shortcuts" },
  { id: "ai", label: "AI", blurb: "Choose research depth and configure your selected local or hosted model.", keywords: "model reasoning effort research depth quick deep provider key openrouter temperature" },
  { id: "sources", label: "Sources", blurb: "What the advisor may draw on when answering: web research first, then context you added.", keywords: "personal context knowledge rag web search memory auto save" },
  { id: "privacy", label: "Privacy & data", blurb: "Standard storage is readable; the secure stack encrypts storage while locked. Review exports and backups.", keywords: "privacy export import backup reset delete erase embeddings vectors rebuild openai sends data local" },
  { id: "advanced", label: "Advanced", blurb: "For tinkering: limits, prompts and debugging.", keywords: "retrieval limits candidates rerank passages prompts system advisor debug trace" },
  { id: "about", label: "About", blurb: "Health of everything behind the scenes.", keywords: "system health status version database disk keyboard shortcuts about" },
] as const;
type GroupId = (typeof GROUPS)[number]["id"];

function matches(q: string, ...texts: Array<string | undefined>): boolean {
  if (!q) return true;
  const hay = texts.filter(Boolean).join(" ").toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}

function Row({ text, children, htmlFor, q }: { text: RowText; children: ReactNode; htmlFor?: string; q: string }) {
  if (!matches(q, text.label, text.hint)) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-line py-3.5 last:border-b-0">
      <div className="min-w-0 flex-1 basis-56">
        <label htmlFor={htmlFor} className="text-sm font-medium">{text.label}</label>
        {text.hint && <p className="text-xs text-ink-faint">{text.hint}</p>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function Group({ id, q, rows, children }: { id: GroupId; q: string; rows?: RowText[]; children: ReactNode }) {
  const g = GROUPS.find((x) => x.id === id)!;
  const rowHit = rows?.some((r) => matches(q, r.label, r.hint));
  if (q && !rowHit && !matches(q, g.label, g.keywords)) return null;
  return (
    <section id={id} aria-labelledby={`${id}-h`} className="scroll-mt-20">
      <h2 id={`${id}-h`} className="font-display text-2xl">{g.label}</h2>
      <p className="mt-0.5 text-sm text-ink-soft">{g.blurb}</p>
      <div className="mt-3 space-y-4">{children}</div>
    </section>
  );
}

// ---------------------------------------------------------------- the view ---------------------------------------------
export function SettingsView() {
  const { settings, settingsError, updateSettings, status, setSetupOpen } = useApp();
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const [active, setActive] = useState<GroupId>("general");
  const [tz, setTz] = useState("");
  useEffect(() => setTz(Intl.DateTimeFormat().resolvedOptions().timeZone), []);

  // highlight the section currently in view
  useEffect(() => {
    const els = GROUPS.map((g) => document.getElementById(g.id)).filter(Boolean) as HTMLElement[];
    if (!els.length) return;
    const io = new IntersectionObserver((entries) => {
      const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
      if (vis) setActive(vis.target.id as GroupId);
    }, { rootMargin: "-10% 0px -70% 0px" });
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [settings, q]);
  useEffect(() => {
    const h = window.location.hash.slice(1);
    if (h) setTimeout(() => document.getElementById(h)?.scrollIntoView(), 50);
  }, [settings]);

  if (settingsError) return <div className="mx-auto max-w-3xl p-6"><Notice tone="danger">{settingsError} <span className="block text-xs opacity-80">Your data is safe — check that the app and its database are running, then reload.</span></Notice></div>;
  if (!settings) {
    return (
      <div className="mx-auto w-full max-w-5xl space-y-4 px-4 py-6 sm:px-6" role="status" aria-label="Loading settings">
        <Skeleton className="h-9 w-40" />
        {[0, 1, 2].map((i) => <Skeleton key={i} className="h-32 w-full" />)}
      </div>
    );
  }
  const none = q && !GROUPS.some((g) => matches(q, g.label, g.keywords)) && !Object.values(T).some((r: RowText) => matches(q, r.label, r.hint));

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="font-display text-3xl">Settings</h2>
          <p className="mt-1 text-sm text-ink-soft">Changes apply immediately and are stored on this machine.</p>
        </div>
        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-ink-faint" aria-hidden />
          <input aria-label="Search settings" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search settings" className={cn(inputCls, "pl-8")} />
        </div>
      </div>

      <div className="mt-5 grid gap-8 lg:grid-cols-[11rem_1fr]">
        <nav aria-label="Settings sections" className="lg:sticky lg:top-4 lg:self-start">
          <ul className="-mx-4 flex gap-1 overflow-x-auto px-4 pb-1 lg:mx-0 lg:flex-col lg:overflow-visible lg:px-0">
            {GROUPS.map((g) => (
              <li key={g.id} className="shrink-0">
                <a
                  href={`#${g.id}`}
                  onClick={(e) => {
                    e.preventDefault();
                    setQuery("");
                    setActive(g.id);
                    history.replaceState(null, "", `#${g.id}`);
                    setTimeout(() => document.getElementById(g.id)?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }), 0);
                  }}
                  aria-current={active === g.id ? "true" : undefined}
                  className={cn("block whitespace-nowrap rounded-lg px-3 py-1.5 text-sm [@media(pointer:coarse)]:py-2.5", active === g.id ? "bg-accent-soft font-medium text-accent" : "text-ink-soft hover:bg-surface-2/70 hover:text-ink")}
                >
                  {g.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <div className="min-w-0 space-y-10">
          {none && <p className="py-10 text-center text-sm text-ink-faint">No settings match “{query}”.</p>}

          <Group id="general" q={q} rows={[T.theme, T.showSources, T.setupGuide, T.timezone]}>
            <Card className="px-5 py-1">
              <Row q={q} text={T.theme}><Segmented label="Theme" value={settings.theme} options={[{ value: "system", label: "System" }, { value: "light", label: "Light" }, { value: "dark", label: "Dark" }]} onChange={(v) => updateSettings({ theme: v })} /></Row>
              <Row q={q} text={T.showSources}><Switch label="Show sources" checked={settings.showSources} onChange={(v) => updateSettings({ showSources: v })} /></Row>
              <Row q={q} text={T.timezone}><span className="text-sm tabular-nums text-ink-soft">{tz || "…"}</span></Row>
              <Row q={q} text={T.setupGuide}><Button onClick={() => { try { localStorage.removeItem("pw.setup.dismissed"); localStorage.removeItem("pw.checklist.hidden"); } catch { /* ignore */ } setSetupOpen(true); }}>Open guide</Button></Row>
            </Card>
            {matches(q, "keyboard shortcuts", GROUPS[0].keywords) && <Shortcuts />}
          </Group>

          <Group id="ai" q={q} rows={[T.model, T.effort, T.depth]}>
            <ProviderKey />
            <Card className="px-5 py-1">
              <ModelRows s={settings} update={updateSettings} q={q} />
              <Row q={q} text={T.depth}><Segmented label="Research depth" value={settings.researchDepth ?? "deep"} options={[{ value: "auto", label: "Auto" }, { value: "quick", label: "Quick" }, { value: "deep", label: "Deep" }]} onChange={(v) => updateSettings({ researchDepth: v })} /></Row>
            </Card>
            {matches(q, "temperature", "model") && <p className="px-1 text-xs text-ink-faint">Sampling uses the selected provider’s defaults.</p>}
          </Group>

          <Group id="sources" q={q} rows={[T.web, T.personal, T.memory, T.autosave, T.rag]}>
            <Card className="px-5 py-1">
              <Row q={q} text={T.personal}><Switch label="Personal context" checked={settings.personalContextEnabled} onChange={(v) => updateSettings({ personalContextEnabled: v })} /></Row>
              <Row q={q} text={T.web}><Switch label="Web search" checked={settings.webSearchEnabled} onChange={(v) => updateSettings({ webSearchEnabled: v })} /></Row>
              <Row q={q} text={T.memory}><Switch label="Memory" checked={settings.memoryEnabled} onChange={(v) => updateSettings({ memoryEnabled: v })} /></Row>
              <Row q={q} text={T.autosave}><Switch label="Automatic memory saving" checked={settings.autoSaveMemory} disabled={!settings.memoryEnabled} onChange={(v) => updateSettings({ autoSaveMemory: v })} /></Row>
            </Card>
          </Group>

          <Group id="privacy" q={q}>
            {matches(q, "privacy openai sends data local", GROUPS[3].keywords) && <PrivacyCard />}
            <DataControls />
          </Group>

          <Group id="advanced" q={q} rows={[T.candidates, T.rerank, T.passages, T.debug]}>
            <Card className="px-5 py-1">
              <Row q={q} text={T.debug}><Switch label="Debug mode" checked={settings.debugMode} onChange={(v) => updateSettings({ debugMode: v })} /></Row>
              <NumberRow q={q} text={T.candidates} value={settings.maxRetrievalCandidates} min={5} max={200} onCommit={(n) => updateSettings({ maxRetrievalCandidates: n })} />
              <NumberRow q={q} text={T.rerank} value={settings.maxRerankCandidates} min={3} max={100} onCommit={(n) => updateSettings({ maxRerankCandidates: n })} />
              <NumberRow q={q} text={T.passages} value={settings.maxContextChunks} min={1} max={30} onCommit={(n) => updateSettings({ maxContextChunks: n })} />
            </Card>
            {matches(q, "prompts system advisor", GROUPS[4].keywords) && <Prompts />}
          </Group>

          <Group id="about" q={q}>
            <Card className="px-5 py-2">
              <SystemChecks status={status} />
              {status && <p className="border-t border-line pt-3 text-xs text-ink-faint">{status.db.migrations} database migrations · chat model {status.openai.model} · embeddings {status.openai.embeddingModel} · {status.knowledge.chunks.toLocaleString()} indexed passages</p>}
            </Card>
          </Group>
        </div>
      </div>
    </div>
  );
}

function Shortcuts() {
  const rows: Array<[string, string]> = [["⌘ / Ctrl + K", "Search everything and run actions"], ["/", "Jump to the message box"], ["Enter · Shift+Enter", "Send · new line"], ["Esc", "Close dialogs and drawers"]];
  return (
    <Card className="px-5 py-3">
      <h3 className="text-sm font-medium">Keyboard shortcuts</h3>
      <dl className="mt-2 grid gap-y-1.5 text-sm">
        {rows.map(([k, d]) => (
          <div key={k} className="flex items-baseline gap-3"><dt className="w-40 shrink-0"><kbd className="rounded border border-line bg-surface-2 px-1.5 py-0.5 text-[11px]">{k}</kbd></dt><dd className="min-w-0 text-ink-soft">{d}</dd></div>
        ))}
      </dl>
    </Card>
  );
}

function PrivacyCard() {
  return <Card className="p-5" data-testid="privacy-card">
    <h3 className="font-display text-lg">Privacy and your vault</h3>
    <p className="mt-2 text-sm">Configure local inference or a hosted provider. Hosted inference sends messages and selected context to that provider; optional embeddings also send text to the configured endpoint. Standard storage is not encrypted by this app; only the separate secure stack encrypts storage while locked. Skills are local instructions, and model-facing tools have no shell or arbitrary filesystem access. Microphone input is unavailable.</p>
    <p className="mt-2 text-sm">The secure Docker stack encrypts saved database content, context documents, logs and backups. Unlock with your password after a restart or lock; use “Lock vault” when finished. Drafts stay in page memory and disappear on refresh.</p>
    <p className="mt-2 text-sm">Internet research sends queries to search services selected by the adapter: SearXNG for local/compatible mode, hosted search for OpenAI, or the configured OpenRouter search plugin. Disable web research for private topics; anonymization cannot guarantee removal of every identifying detail.</p>
    <p className="mt-2 text-sm">Encryption protects saved files. Host administrators, Docker access, browser-control tools and unrestricted assistants may access an unlocked runtime. It cannot protect against a compromised host or modified application.</p>
  </Card>;
}

function ModelRows({ s, update, q }: { s: SettingsDTO; update: (p: Partial<SettingsDTO>) => Promise<unknown>; q: string }) {
  const [model, setModel] = useState(s.model);
  useEffect(() => setModel(s.model), [s.model]);
  return (
    <>
      <Row q={q} text={T.model} htmlFor="model">
        <input id="model" value={model} onChange={(e) => setModel(e.target.value)} onBlur={() => model.trim() && model !== s.model && update({ model: model.trim() })} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} className={cn(inputCls, "w-56")} />
      </Row>
      <Row q={q} text={T.effort} htmlFor="effort">
        <select id="effort" value={s.reasoningEffort} onChange={(e) => update({ reasoningEffort: e.target.value as SettingsDTO["reasoningEffort"] })} className={cn(inputCls, "w-40")}>
          {(["none", "minimal", "low", "medium", "high", "xhigh"] as const).map((x) => <option key={x}>{x}</option>)}
        </select>
      </Row>
    </>
  );
}

function NumberRow({ text, value, min, max, onCommit, q }: { text: RowText; value: number; min: number; max: number; onCommit: (n: number) => void; q: string }) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  const commit = () => {
    const n = Math.max(min, Math.min(max, Math.round(Number(v)) || value));
    setV(String(n));
    if (n !== value) onCommit(n);
  };
  return (
    <Row q={q} text={text} htmlFor={text.label}>
      <input id={text.label} type="number" min={min} max={max} value={v} onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} className={cn(inputCls, "w-24 text-right tabular-nums")} />
    </Row>
  );
}

function Prompts() {
  const { toast } = useApp();
  const [prompts, setPrompts] = useState<PromptDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<string>("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const r = await api.get<{ prompts: PromptDTO[] }>("/api/prompts");
      setPrompts(r.prompts);
      setSel((s) => s || r.prompts[0]?.name || "");
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  const cur = prompts?.find((p) => p.name === sel);
  useEffect(() => setDraft(cur?.content ?? ""), [cur?.name, cur?.content]);

  const save = async () => {
    setBusy(true);
    try {
      await api.put(`/api/prompts/${sel}`, { content: draft });
      toast("Prompt saved.", "success");
      await load();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };
  const reset = async () => {
    setBusy(true);
    try {
      await api.del(`/api/prompts/${sel}`);
      toast("Reset to default.", "success");
      await load();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="px-5 py-4">
      <h3 className="font-display text-lg">Prompts</h3>
      <p className="text-sm text-ink-soft">The advisor’s instructions are modular. Edit any component — overrides are stored locally and can be reset.</p>
      <div className="mt-3">
        {error && <Notice tone="danger">{error}</Notice>}
        {!prompts && !error && <Skeleton className="h-40 w-full" />}
        {prompts && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <select aria-label="Prompt" value={sel} onChange={(e) => setSel(e.target.value)} className={cn(inputCls, "w-56")}>
                {prompts.map((p) => <option key={p.name} value={p.name}>{p.name}{p.isOverridden ? " •" : ""}</option>)}
              </select>
              {cur?.isOverridden && <Badge tone="warn">customised</Badge>}
            </div>
            <textarea aria-label="Prompt text" value={draft} onChange={(e) => setDraft(e.target.value)} rows={14} spellCheck={false} className={cn(inputCls, "font-mono text-[12.5px] leading-relaxed")} />
            <div className="flex gap-2">
              <Button variant="primary" onClick={save} loading={busy} disabled={!cur || draft === cur.content}>Save override</Button>
              <Button onClick={reset} disabled={busy || !cur?.isOverridden}>Reset to default</Button>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- data controls ---------------------------------------
interface Stats { conversations: number; messages: number; memories: number; contextDocs: number; knowledgeSources: number; chunks: number; embeddings?: number; uploadsBytes: number; exportsBytes?: number; backupsBytes?: number }
interface BackupRow { name: string; bytes: number; createdAt: string }

function DataControls() {
  const { toast, refreshStatus, status } = useApp();
  const [stats, setStats] = useState<Stats | null>(null);
  const [backups, setBackups] = useState<BackupRow[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [scope, setScope] = useState<EmbeddingScopeRequest["scope"]>("all");
  const [importResult, setImportResult] = useState<ImportResponse | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [phrase, setPhrase] = useState("");
  const [includeKnowledge, setIncludeKnowledge] = useState(false);
  const importRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    api.get<Stats>("/api/data/stats").then(setStats).catch(() => undefined);
    api.get<{ backups: BackupRow[] }>("/api/data/backups").then((r) => setBackups(r.backups)).catch(() => undefined);
  }, []);
  useEffect(() => {
    refresh();
  }, [refresh]);

  const run = async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key);
    try {
      const msg = await fn();
      if (msg) toast(msg, "success");
      refresh();
      void refreshStatus();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(null);
    }
  };
  const row = (text: RowText, children: ReactNode) => (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-line py-3.5 last:border-b-0">
      <div className="min-w-0 flex-1 basis-56"><div className="text-sm font-medium">{text.label}</div>{text.hint && <p className="text-xs text-ink-faint">{text.hint}</p>}</div>
      <div className="shrink-0">{children}</div>
    </div>
  );
  const erase = stats ? `${stats.conversations.toLocaleString()} conversation${stats.conversations === 1 ? "" : "s"} (${stats.messages.toLocaleString()} messages), ${stats.memories.toLocaleString()} memor${stats.memories === 1 ? "y" : "ies"}, your life-context documents, and ${bytes(stats.uploadsBytes)} of private uploads` : "all conversations, memories, life-context documents and private uploads";

  return (
    <Card className="px-5 py-1">
      {stats && (
        <div className="grid grid-cols-2 gap-x-6 gap-y-1 border-b border-line py-3.5 text-sm sm:grid-cols-4">
          {([["Conversations", stats.conversations], ["Messages", stats.messages], ["Memories", stats.memories], ["Context docs", stats.contextDocs], ["Sources", stats.knowledgeSources], ["Passages", stats.chunks]] as const).map(([l, v]) => (
            <div key={l}><span className="font-display text-lg tabular-nums">{v.toLocaleString()}</span> <span className="text-xs text-ink-faint">{l}</span></div>
          ))}
          <div><span className="font-display text-lg">{bytes(stats.uploadsBytes)}</span> <span className="text-xs text-ink-faint">uploads</span></div>
        </div>
      )}
      {row({ label: "Export all data", hint: "Standard mode downloads a readable export. Secure mode disables plaintext downloads; back up the locked ciphertext volume instead." }, <a href="/api/export" download className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-3.5 text-sm font-medium hover:bg-surface-2"><Download className="size-4" /> Download</a>)}
      {row({ label: "Import data", hint: "Restore from an export zip. Existing data is kept; imported items are added." }, (
        <>
          <input ref={importRef} type="file" accept=".zip,application/zip" className="hidden" onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (!f) return;
            run("import", async () => {
              const form = new FormData();
              form.set("file", f);
              const r = await api.upload<ImportResponse>("/api/import", form);
              setImportResult(r);
              return "Import complete.";
            });
          }} />
          <Button onClick={() => importRef.current?.click()} loading={busy === "import"}><Upload className="size-4" /> Choose zip…</Button>
        </>
      ))}
      {importResult && (
        <div className="border-b border-line py-3 text-sm text-ink-soft">
          Imported {importResult.imported.conversations} conversations, {importResult.imported.messages} messages, {importResult.imported.memories} memories, {importResult.imported.contextDocs} context documents.
          {importResult.warnings.map((w, i) => <p key={i} className="text-warn">{w}</p>)}
        </div>
      )}
      {row({ label: "Back up now", hint: "Writes a full backup into data/backups" }, <Button onClick={() => run("backup", async () => { const r = await api.post<{ path: string; bytes: number }>("/api/data/backup"); return `Backup written (${bytes(r.bytes)}).`; })} loading={busy === "backup"}><HardDrive className="size-4" /> Back up</Button>)}
      {backups.length > 0 && (
        <ul className="border-b border-line py-2 text-xs text-ink-faint">
          {backups.slice(0, 5).map((b) => <li key={b.name} className="flex justify-between gap-3 py-0.5"><span className="truncate">{b.name}</span><span className="shrink-0">{bytes(b.bytes)} · {formatDateTime(b.createdAt)}</span></li>)}
        </ul>
      )}
      {status?.openai.embeddingsEnabled !== false && row({ label: "Rebuild embeddings", hint: "Re-embed content (e.g. after changing the embedding model). Uses the OpenAI API and can take a while for a big library." }, (
        <div className="flex items-center gap-2">
          <select aria-label="Scope" value={scope} onChange={(e) => setScope(e.target.value as EmbeddingScopeRequest["scope"])} className={cn(inputCls, "w-auto py-1.5")}><option value="all">Everything</option><option value="personal">Personal data</option><option value="knowledge">Knowledge base</option></select>
          <Button onClick={() => run("rebuild", async () => { const r = await api.post<{ embedded: number }>("/api/data/rebuild-embeddings", { scope }); return `Re-embedded ${r.embedded} items.`; })} loading={busy === "rebuild"}>Rebuild</Button>
        </div>
      ))}
      {status?.openai.embeddingsEnabled !== false && row({ label: "Clear vector index", hint: "Deletes embeddings (not your data). Semantic search falls back to keywords until you rebuild." }, <Button variant="danger" onClick={() => setConfirmClear(true)}>Clear vectors…</Button>)}
      {row({ label: "Delete all personal data", hint: "Conversations, memories, life context, private documents and their embeddings. Public knowledge is kept unless you choose otherwise." }, <Button variant="danger" onClick={() => { setPhrase(""); setConfirmReset(true); }}><Trash2 className="size-4" /> Delete everything…</Button>)}

      <Modal open={confirmClear} onClose={() => setConfirmClear(false)} title="Clear the vector index?" footer={<><Button onClick={() => setConfirmClear(false)}>Cancel</Button><Button variant="danger" onClick={() => { setConfirmClear(false); run("clear", async () => { const r = await api.post<{ cleared: number }>("/api/data/clear-vectors", { scope }); return `Cleared ${r.cleared} vectors.`; }); }}>Clear ({scope})</Button></>}>
        <p className="text-sm text-ink-soft">This removes embeddings for <b>{scope === "all" ? "everything" : scope === "personal" ? "personal data" : "the knowledge base"}</b>{stats?.embeddings ? <> (about {stats.embeddings.toLocaleString()} vectors in total)</> : null}. Your documents, conversations and memories stay. Until you rebuild, search uses keywords only.</p>
      </Modal>
      <Modal open={confirmReset} onClose={() => setConfirmReset(false)} title="Delete all personal data?" footer={<><Button onClick={() => setConfirmReset(false)}>Cancel</Button><Button variant="danger" loading={busy === "reset"} disabled={phrase !== "DELETE ALL PERSONAL DATA"} onClick={() => run("reset", async () => { await api.post("/api/data/reset", { confirm: phrase, includeKnowledge }); setConfirmReset(false); window.location.href = "/"; return undefined; })}>Delete permanently</Button></>}>
        <div className="space-y-3 text-sm text-ink-soft">
          <p>This will permanently erase <b className="text-ink">{erase}</b> from this machine. It cannot be undone — consider exporting first.</p>
          <label className="flex items-center gap-2"><input type="checkbox" checked={includeKnowledge} onChange={(e) => setIncludeKnowledge(e.target.checked)} /> Also delete the public knowledge base{stats ? ` (${stats.chunks.toLocaleString()} passages — re-downloading and re-indexing costs time and a little money)` : ""}</label>
          <div>
            <label htmlFor="reset-phrase" className="mb-1 block text-xs font-medium text-ink">Type <code>DELETE ALL PERSONAL DATA</code> to confirm</label>
            <input id="reset-phrase" value={phrase} onChange={(e) => setPhrase(e.target.value)} className={inputCls} autoComplete="off" />
          </div>
        </div>
      </Modal>
    </Card>
  );
}
