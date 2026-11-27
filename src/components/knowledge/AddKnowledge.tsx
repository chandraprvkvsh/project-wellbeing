"use client";
import { AlertTriangle, Check, FileUp, FolderUp, Globe, RotateCcw, Upload, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { Badge, Button, Card, Spinner, inputCls } from "@/components/ui";
import { ACCEPT, isSupportedName } from "@/components/knowledge/status";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { bytes } from "@/lib/format";

const MAX_BROWSER_UPLOAD = 25 * 1024 * 1024;
const MAX_FILES = 500;
const CONCURRENCY = 2;

interface Item {
  id: number;
  file: File;
  label: string;
  state: "queued" | "uploading" | "done" | "duplicate" | "error";
  pct: number;
  message?: string;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const entries = Array.from(dt.items ?? []).map((i: any) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return Array.from(dt.files);
  const out: File[] = [];
  const walk = async (entry: any, prefix: string): Promise<void> => {
    if (out.length >= MAX_FILES * 4) return;
    if (entry.isFile) {
      const f: File = await new Promise((res, rej) => entry.file(res, rej));
      Object.defineProperty(f, "webkitRelativePath", { value: prefix + f.name });
      out.push(f);
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      let batch: any[];
      do {
        batch = await new Promise<any[]>((res, rej) => reader.readEntries(res, rej));
        for (const e of batch) await walk(e, `${prefix}${entry.name}/`);
      } while (batch.length);
    }
  };
  for (const e of entries) await walk(e, "");
  return out;
}

function uploadWithProgress(file: File, fields: Record<string, string>, onProgress: (frac: number) => void): Promise<{ duplicate?: boolean; source?: { title: string } }> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.set("file", file);
    for (const [k, v] of Object.entries(fields)) if (v) form.set(k, v);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/knowledge/upload");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let body: any;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body ?? {});
      else reject(new Error(body?.error?.message ?? `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error("Can't reach the local server. Is Project Wellbeing running?"));
    xhr.send(form);
  });
}

/** One obvious place to add knowledge: drop files or whole folders (many at once, with per-file progress), pick them, or paste a web address. */
export function AddKnowledge({ onAdded }: { onAdded: () => void }) {
  const { toast } = useApp();
  const [items, setItems] = useState<Item[]>([]);
  const [dragging, setDragging] = useState(false);
  const [visibility, setVisibility] = useState<"USER_PRIVATE" | "PUBLIC">("USER_PRIVATE");
  const [category, setCategory] = useState("");
  const [url, setUrl] = useState("");
  const [urlBusy, setUrlBusy] = useState(false);
  const [urlError, setUrlError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const dirRef = useRef<HTMLInputElement>(null);
  const running = useRef(0);
  const nextId = useRef(0);
  const fieldsRef = useRef({ visibility, category });
  fieldsRef.current = { visibility, category };
  const itemsRef = useRef<Item[]>([]);
  itemsRef.current = items;

  const patch = useCallback((id: number, p: Partial<Item>) => setItems((l) => l.map((x) => (x.id === id ? { ...x, ...p } : x))), []);

  const pump = useCallback(() => {
    while (running.current < CONCURRENCY) {
      const next = itemsRef.current.find((x) => x.state === "queued");
      if (!next) break;
      running.current++;
      patch(next.id, { state: "uploading", pct: 0 });
      itemsRef.current = itemsRef.current.map((x) => (x.id === next.id ? { ...x, state: "uploading" } : x));
      const f = fieldsRef.current;
      uploadWithProgress(next.file, { visibility: f.visibility, category: f.category.trim() }, (p) => patch(next.id, { pct: p }))
        .then((r) => patch(next.id, { state: r.duplicate ? "duplicate" : "done", pct: 1, message: r.duplicate ? "Already in your library" : "Queued for indexing" }))
        .catch((e) => patch(next.id, { state: "error", message: errorMessage(e) }))
        .finally(() => {
          running.current--;
          onAdded();
          setTimeout(pump, 0);
        });
    }
  }, [onAdded, patch]);

  useEffect(() => {
    if (items.some((x) => x.state === "queued")) pump();
  }, [items, pump]);

  const addFiles = (files: File[]) => {
    const ok: Item[] = [];
    let skipped = 0;
    let tooBig = 0;
    for (const file of files.slice(0, MAX_FILES * 4)) {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      if (!isSupportedName(file.name) || rel.split("/").some((p) => p.startsWith("."))) {
        skipped++;
        continue;
      }
      if (ok.length >= MAX_FILES) break;
      const big = file.size > MAX_BROWSER_UPLOAD;
      if (big) tooBig++;
      ok.push({
        id: ++nextId.current, file, label: rel, pct: 0,
        state: big ? "error" : "queued",
        message: big ? `Too large for the browser (${bytes(file.size)}). Copy it into knowledge/sources — it is picked up automatically.` : undefined,
      });
    }
    if (!ok.length) {
      toast(skipped ? "Nothing to add: PDF, EPUB, DOCX, HTML, Markdown and text files are supported." : "No files found.", "info");
      return;
    }
    setItems((l) => [...ok, ...l].slice(0, 200));
    if (skipped) toast(`${skipped} file${skipped === 1 ? "" : "s"} skipped (unsupported type or hidden).`, "info");
    if (tooBig) toast(`${tooBig} file${tooBig === 1 ? " is" : "s are"} too large for the browser — use the knowledge/sources folder.`, "info", { duration: 6000 });
  };

  const addUrl = async () => {
    setUrlBusy(true);
    setUrlError(null);
    try {
      await api.post("/api/knowledge/url", { url: url.trim(), visibility: visibility === "USER_PRIVATE" ? "USER_PRIVATE" : "PUBLIC", category: category.trim() || undefined });
      toast("Web page added — indexing it now.", "success");
      setUrl("");
      onAdded();
    } catch (e) {
      setUrlError(errorMessage(e));
    } finally {
      setUrlBusy(false);
    }
  };

  const active = items.filter((x) => x.state === "queued" || x.state === "uploading").length;
  const finished = items.filter((x) => x.state === "done" || x.state === "duplicate").length;

  return (
    <Card className="p-4">
      <div
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
        onDrop={async (e) => { e.preventDefault(); setDragging(false); addFiles(await filesFromDrop(e.dataTransfer)); }}
        className={cn("rounded-xl border-2 border-dashed p-5 text-center transition-colors", dragging ? "border-accent bg-accent-soft" : "border-line-strong bg-surface-2/40")}
      >
        <Upload className="mx-auto size-6 text-ink-faint" aria-hidden />
        <p className="mt-2 font-medium">Add knowledge</p>
        <p className="mx-auto mt-0.5 max-w-lg text-sm text-ink-soft">Drop books, papers or notes here — whole folders work too. PDF, EPUB, DOCX, HTML, Markdown or text. Files are stored by this installation; indexing can send text to your configured embeddings or utility provider.</p>
        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
          <input ref={fileRef} type="file" multiple accept={ACCEPT} className="hidden" onChange={(e) => { if (e.target.files?.length) addFiles(Array.from(e.target.files)); e.target.value = ""; }} />
          <input ref={dirRef} type="file" className="hidden" {...({ webkitdirectory: "", directory: "" } as Record<string, string>)} onChange={(e) => { if (e.target.files?.length) addFiles(Array.from(e.target.files)); e.target.value = ""; }} />
          <Button variant="primary" onClick={() => fileRef.current?.click()}><FileUp className="size-4" /> Choose files</Button>
          <Button onClick={() => dirRef.current?.click()}><FolderUp className="size-4" /> Choose a folder</Button>
          <select aria-label="Visibility" value={visibility} onChange={(e) => setVisibility(e.target.value as "USER_PRIVATE" | "PUBLIC")} className={cn(inputCls, "w-auto py-1.5")}>
            <option value="USER_PRIVATE">Private — my own document</option>
            <option value="PUBLIC">Public source (a book or paper)</option>
          </select>
          <input aria-label="Category (optional)" placeholder="Category (optional)" value={category} onChange={(e) => setCategory(e.target.value)} className={cn(inputCls, "w-44 py-1.5")} />
        </div>
        <p className="mt-2 text-xs text-ink-faint">Private documents are tagged <b>USER_PRIVATE</b>: usable for you, never confused with public sources. Prefer a big library? Copy files into <b>knowledge/sources</b> — it is watched automatically.</p>
      </div>

      {items.length > 0 && (
        <div className="mt-3" aria-live="polite">
          <div className="mb-1.5 flex items-center justify-between text-xs text-ink-faint">
            <span>{active ? `Uploading ${active} file${active === 1 ? "" : "s"}…` : `${finished} of ${items.length} added`}</span>
            <button type="button" className="underline underline-offset-2 hover:text-ink" onClick={() => setItems((l) => l.filter((x) => x.state === "queued" || x.state === "uploading"))}>Clear finished</button>
          </div>
          <ul className="max-h-64 space-y-1 overflow-y-auto pr-1">
            {items.slice(0, 60).map((u) => (
              <li key={u.id} className="flex items-center gap-2 rounded-lg px-1 py-1 text-sm">
                {u.state === "uploading" || u.state === "queued" ? <Spinner className="size-3.5 shrink-0" /> : u.state === "error" ? <AlertTriangle className="size-3.5 shrink-0 text-danger" /> : <Check className="size-3.5 shrink-0 text-local" />}
                <span className="min-w-0 flex-1">
                  <span className="block truncate" title={u.label}>{u.label}</span>
                  {u.state === "uploading" && <span className="mt-0.5 block h-1 overflow-hidden rounded-full bg-surface-3"><span className="block h-full bg-accent transition-all" style={{ width: `${Math.round(u.pct * 100)}%` }} /></span>}
                  {(u.state === "error" || u.state === "done" || u.state === "duplicate") && u.message && <span className={cn("block truncate text-xs", u.state === "error" ? "text-danger" : "text-ink-faint")} title={u.message}>{u.message}</span>}
                </span>
                <span className="shrink-0 text-xs text-ink-faint tabular-nums">{bytes(u.file.size)}</span>
                {u.state === "duplicate" && <Badge tone="neutral">duplicate</Badge>}
                {u.state === "error" && !u.message?.startsWith("Too large") && (
                  <button type="button" aria-label={`Retry ${u.label}`} className="rounded p-1 text-ink-soft hover:bg-surface-2" onClick={() => patch(u.id, { state: "queued", message: undefined, pct: 0 })}><RotateCcw className="size-3.5" /></button>
                )}
                {u.state !== "uploading" && <button type="button" aria-label={`Remove ${u.label} from the list`} className="rounded p-1 text-ink-faint hover:bg-surface-2" onClick={() => setItems((l) => l.filter((x) => x.id !== u.id))}><X className="size-3.5" /></button>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <form onSubmit={(e) => { e.preventDefault(); if (url.trim()) addUrl(); }} className="mt-4 border-t border-line pt-4">
        <label htmlFor="kb-url" className="mb-1.5 flex items-center gap-1.5 text-sm font-medium"><Globe className="size-4 text-ink-faint" aria-hidden /> Add from a web address</label>
        <div className="flex flex-wrap gap-2">
          <input id="kb-url" type="url" inputMode="url" value={url} onChange={(e) => { setUrl(e.target.value); setUrlError(null); }} placeholder="https://… (an article, a public-domain text, a PDF)" className={cn(inputCls, "min-w-60 flex-1")} aria-describedby="kb-url-help" />
          <Button type="submit" variant="primary" loading={urlBusy} disabled={!url.trim()}>Add page</Button>
        </div>
        <p id="kb-url-help" className="mt-1 text-xs text-ink-faint">Only public pages that allow automated reading. Pages on your own computer or network are refused, and paywalled pages are never bypassed.</p>
        {urlError && <p role="alert" className="mt-1.5 text-sm text-danger">{urlError}</p>}
      </form>
    </Card>
  );
}
