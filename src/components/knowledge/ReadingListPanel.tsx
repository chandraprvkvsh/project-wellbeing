"use client";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Copy, FileUp, FolderSearch } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { Badge, Button, Card, Notice, Progress, Segmented, Spinner, inputCls } from "@/components/ui";
import { api, errorMessage, qs } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { ChecklistResponse, ChecklistRowDTO, FolderScanDTO, FolderScanOutcomeDTO, GetFolderScanResponse } from "@/shared/api";

const STATUS: Record<ChecklistRowDTO["status"], { text: string; tone: "neutral" | "accent" | "local" | "warn" | "danger" }> = {
  ingested: { text: "Indexed", tone: "local" },
  "have-file": { text: "File found — scan to index", tone: "accent" },
  missing: { text: "To acquire", tone: "warn" },
  failed: { text: "Failed", tone: "danger" },
  partial: { text: "Partly indexed", tone: "warn" },
  "auto-pending": { text: "Auto-downloads", tone: "neutral" },
};
const OUTCOME_TONE: Record<FolderScanOutcomeDTO["status"], "neutral" | "accent" | "local" | "warn" | "danger"> = {
  added: "local", updated: "local", unchanged: "neutral", partial: "warn", duplicate: "neutral", ambiguous: "warn", failed: "danger", unsupported: "danger", skipped: "neutral",
};
const PAGE = 40;

function eta(s?: number | null): string {
  if (s === null || s === undefined) return "estimating…";
  if (s < 90) return `~${s}s left`;
  return `~${Math.round(s / 60)} min left`;
}

export function ReadingListPanel({ onChange }: { onChange?: () => void }) {
  const { toast } = useApp();
  const [open, setOpen] = useState(true);
  const [data, setData] = useState<ChecklistResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tier, setTier] = useState<"all" | "1" | "2" | "3">("1");
  const [status, setStatus] = useState<"" | ChecklistRowDTO["status"]>("missing");
  const [category, setCategory] = useState("");
  const [q, setQ] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [scan, setScan] = useState<FolderScanDTO | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [uploading, setUploading] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const uploadFor = useRef<ChecklistRowDTO | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api.get<ChecklistResponse>(`/api/knowledge/checklist${qs({ tier: tier === "all" ? undefined : tier, status, category, q: q.trim() })}`));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [tier, status, category, q]);

  useEffect(() => {
    const t = setTimeout(load, q ? 250 : 0);
    return () => clearTimeout(t);
  }, [load, q]);
  useEffect(() => setShown(PAGE), [tier, status, category, q]);

  // pick up a scan that is already running (or the last finished one) when the page opens
  useEffect(() => {
    api.get<GetFolderScanResponse>("/api/knowledge/scan-folder").then((r) => r.scan && setScan(r.scan)).catch(() => undefined);
  }, []);
  // poll a running scan
  useEffect(() => {
    if (scan?.status !== "running") return;
    const t = setInterval(async () => {
      try {
        const r = await api.get<GetFolderScanResponse>(`/api/knowledge/scan-folder?id=${scan.id}`);
        if (r.scan) setScan(r.scan);
        if (r.scan && r.scan.status !== "running") {
          load();
          onChange?.();
        }
      } catch {
        /* keep polling */
      }
    }, 1500);
    return () => clearInterval(t);
  }, [scan?.id, scan?.status, load, onChange]);

  const startScan = async (dryRun = false) => {
    try {
      const r = await api.post<{ id: string; alreadyRunning: boolean }>("/api/knowledge/scan-folder", { dryRun });
      const s = await api.get<GetFolderScanResponse>(`/api/knowledge/scan-folder?id=${r.id}`);
      setScan(s.scan);
      if (r.alreadyRunning) toast("A scan is already running.", "info");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
      setTimeout(() => setCopied((c) => (c === text ? null : c)), 1500);
    } catch {
      toast("Couldn’t copy — select the file name manually.", "error");
    }
  };

  const upload = async (row: ChecklistRowDTO, file: File) => {
    setUploading(row.sourceId);
    try {
      const form = new FormData();
      form.set("file", file);
      form.set("sourceId", row.sourceId);
      await api.upload("/api/knowledge/upload", form);
      toast(`“${row.title}” queued for indexing.`, "success");
      await load();
      onChange?.();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setUploading(null);
    }
  };

  const summary = data?.summary;
  const categories = useMemo(() => (summary?.byCategory ?? []).map((c) => c.category), [summary]);
  const rows = data?.rows ?? [];
  const running = scan?.status === "running";
  const prog = scan?.progress;
  const frac = prog?.total ? (prog.done ?? 0) / prog.total : 0;
  const report = scan?.report;
  const problems = report?.outcomes.filter((o) => ["failed", "unsupported", "ambiguous", "partial"].includes(o.status)) ?? [];

  return (
    <Card className="p-0">
      <button className="flex w-full items-center gap-2 px-4 py-3 text-left" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        <h3 className="font-display text-xl">Reading list progress</h3>
        {summary && <span className="ml-auto text-sm text-ink-soft tabular-nums">{summary.ingested}/{summary.total} indexed · <b className="text-ink">{summary.missing}</b> to acquire</span>}
      </button>
      {open && (
        <div className="space-y-4 border-t border-line px-4 pb-4 pt-3">
          <p className="max-w-3xl text-sm text-ink-soft">
            Save each book you own into <code className="rounded bg-surface-sunk px-1">knowledge/sources/</code> using the file name shown below (EPUB or text-layer PDF works best), then scan the folder.
            Files are matched to this list, split into citable chapters and indexed. Re-scanning skips what is already done.
          </p>

          {summary && (
            <div className="grid gap-3 sm:grid-cols-3">
              {summary.byTier.map((t) => (
                <div key={t.tier} className="rounded-xl border border-line p-3">
                  <div className="flex items-baseline justify-between text-sm"><span className="font-medium">Tier {t.tier} <span className="text-xs font-normal text-ink-faint">{t.tier === 1 ? "core" : t.tier === 2 ? "extended" : "deep"}</span></span><span className="tabular-nums text-ink-soft">{t.ingested}/{t.total}</span></div>
                  <Progress value={t.total ? t.ingested / t.total : 0} className="mt-2" />
                  <div className="mt-1.5 text-xs text-ink-faint">{t.missing} to acquire{t.haveFile ? ` · ${t.haveFile} file(s) waiting to be indexed` : ""}</div>
                </div>
              ))}
            </div>
          )}

          {/* scan */}
          <div className="rounded-xl border border-line bg-surface-sunk/40 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" onClick={() => startScan(false)} loading={running} disabled={running}><FolderSearch className="size-4" /> Scan drop folder</Button>
              <Button onClick={() => startScan(true)} disabled={running}>Preview only</Button>
              {running && (
                <span className="flex min-w-60 flex-1 items-center gap-2 text-sm">
                  <Progress value={frac} className="flex-1" />
                  <span className="tabular-nums text-ink-soft">{prog?.done ?? 0}/{prog?.total ?? "…"}</span>
                  <span className="text-xs text-ink-faint">{eta(prog?.etaSeconds)}</span>
                </span>
              )}
            </div>
            {running && !!prog?.current?.length && <p className="mt-2 truncate text-xs text-ink-faint">Indexing: {prog.current.map((p) => p.split("/").pop()).join(", ")}</p>}
            {scan?.status === "failed" && <Notice tone="danger" className="mt-2">{scan.error ?? "The scan failed."}</Notice>}
            {report && scan?.status === "completed" && (
              <div className="mt-3 space-y-2 text-sm">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-ink-soft">{report.dryRun ? "Preview" : "Last scan"}: {report.files} file(s)</span>
                  {Object.entries(report.counts).map(([k, v]) => <Badge key={k} tone={OUTCOME_TONE[k as FolderScanOutcomeDTO["status"]]}>{v} {k}</Badge>)}
                </div>
                {problems.length > 0 && (
                  <ul className="space-y-1.5">
                    {problems.map((o) => (
                      <li key={o.path} className="rounded-lg border border-line bg-surface px-3 py-2">
                        <div className="flex flex-wrap items-center gap-2"><AlertTriangle className="size-3.5 text-warn" aria-hidden /><span className="truncate font-medium">{o.path.replace(/^knowledge\/sources\//, "")}</span><Badge tone={OUTCOME_TONE[o.status]}>{o.status}</Badge>{o.errorCode && <span className="text-xs text-ink-faint">{o.errorCode}</span>}</div>
                        {o.message && <p className="mt-0.5 text-xs text-ink-soft">{o.message}</p>}
                        {o.candidates?.map((c) => <p key={c.id} className="text-xs text-ink-faint">could be: {c.title} (<code>{c.id}</code>, {c.score})</p>)}
                      </li>
                    ))}
                  </ul>
                )}
                {report.outcomes.some((o) => o.warnings?.length) && <p className="text-xs text-ink-faint">Some files indexed with notes (e.g. non-English text) — see the source’s page.</p>}
              </div>
            )}
          </div>

          {/* filters */}
          <div className="flex flex-wrap items-center gap-2">
            <Segmented label="Tier" value={tier} onChange={setTier} options={[{ value: "all", label: "All" }, { value: "1", label: "Tier 1" }, { value: "2", label: "Tier 2" }, { value: "3", label: "Tier 3" }]} />
            <select aria-label="Reading list status" value={status} onChange={(e) => setStatus(e.target.value as typeof status)} className={cn(inputCls, "w-auto")}>
              <option value="">Any status</option>
              <option value="missing">Still to acquire</option>
              <option value="have-file">File found, not indexed</option>
              <option value="ingested">Indexed</option>
              <option value="failed">Failed</option>
              <option value="auto-pending">Auto-download pending</option>
            </select>
            <select aria-label="Reading list category" value={category} onChange={(e) => setCategory(e.target.value)} className={cn(inputCls, "w-auto")}>
              <option value="">All domains</option>
              {categories.map((c) => <option key={c}>{c}</option>)}
            </select>
            <input aria-label="Filter reading list" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Title or author" className={cn(inputCls, "w-44")} />
          </div>

          {error && <Notice tone="danger">{error}</Notice>}
          {!data && !error && <div className="flex justify-center py-6"><Spinner /></div>}
          {data && rows.length === 0 && <p className="py-4 text-center text-sm text-ink-soft">Nothing matches these filters{status === "missing" ? " — nothing left to acquire here 🎉" : ""}.</p>}
          <ul className="divide-y divide-line rounded-xl border border-line">
            {rows.slice(0, shown).map((r) => {
              const st = STATUS[r.status];
              const fname = r.expectedFilename ?? `${r.id}.epub`;
              return (
                <li key={r.sourceId} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2.5">
                  <div className="min-w-0 flex-1 basis-60">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium leading-snug">{r.title}</span>
                      {r.tier && <Badge>T{r.tier}</Badge>}
                      <Badge tone={st.tone}>{st.text}</Badge>
                    </div>
                    <div className="text-xs text-ink-faint">{[r.author, r.category].filter(Boolean).join(" · ")}{r.note ? ` · ${r.note}` : ""}</div>
                    {r.error && <div className="text-xs text-danger">{r.error}</div>}
                  </div>
                  {r.route === "supply" && r.status !== "ingested" && (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <code className="max-w-56 truncate rounded bg-surface-sunk px-1.5 py-0.5 text-xs" title={fname}>{fname}</code>
                      <button aria-label={`Copy file name ${fname}`} onClick={() => copy(fname)} className="rounded p-1 text-ink-faint hover:bg-surface-sunk hover:text-ink">{copied === fname ? <Check className="size-3.5 text-accent" /> : <Copy className="size-3.5" />}</button>
                      {r.status === "missing" && (
                        <Button size="sm" loading={uploading === r.sourceId} onClick={() => { uploadFor.current = r; fileRef.current?.click(); }}><FileUp className="size-3.5" /> Upload</Button>
                      )}
                    </div>
                  )}
                  {r.route === "auto" && r.status === "auto-pending" && <span className="text-xs text-ink-faint">downloads on “Index all available”</span>}
                </li>
              );
            })}
          </ul>
          {rows.length > shown && <div className="text-center"><Button onClick={() => setShown((n) => n + PAGE)}>Show {Math.min(PAGE, rows.length - shown)} more ({rows.length - shown} left)</Button></div>}
          <input ref={fileRef} type="file" accept=".pdf,.txt,.md,.markdown,.docx,.html,.htm,.epub" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f && uploadFor.current) void upload(uploadFor.current, f); e.target.value = ""; }} />
          <p className="text-xs text-ink-faint">Browser uploads are limited to 25 MB per file — for larger books, drop the file into the folder instead. Scanned PDFs (no selectable text) and DRM-protected files cannot be indexed.</p>
        </div>
      )}
    </Card>
  );
}
