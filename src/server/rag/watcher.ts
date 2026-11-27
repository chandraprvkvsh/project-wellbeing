import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "pg";
import { env } from "@/server/config";
import { query, queryOne, queryRows } from "@/server/db";
import { logger } from "@/server/log";
import { defaultDropDir, listDropFiles, scanFolder, type FileOutcome } from "@/server/rag/folder";
import { processIngestionQueue } from "@/server/rag/ingest";
import { purgeSoftDeleted } from "@/server/rag/sources";

/**
 * Knowledge folder watcher — "drop a book in knowledge/sources and it shows up".
 *
 * Docker bind mounts on macOS/Windows do not deliver file-system events, so this POLLS. Every poll it lists the folder, waits until a
 * file has stopped changing (a half-copied 200 MB PDF must not be indexed), and hands only the changed files to the folder scanner
 * (which matches them to the reading list, de-duplicates by content hash, detects renames, and replaces changed books atomically).
 * Removed files are only MARKED missing — the index is yours and is never deleted behind your back.
 */

// ------------------------------------------------------------------ pure change tracking (unit-tested with a fake clock)
export interface FileStat {
  rel: string;
  size: number;
  mtimeMs: number;
}

export const fileSig = (f: Pick<FileStat, "size" | "mtimeMs">): string => `${f.size}:${Math.round(f.mtimeMs)}`;

interface Tracked {
  sig: string;
  changedAt: number;
}

export class FileTracker {
  private tracked = new Map<string, Tracked>();
  private processed = new Map<string, string>(); // rel → sig already indexed

  /** Mark a file as already indexed at this signature (loaded from the DB so a restart does not re-hash the library). */
  markProcessed(rel: string, sig: string): void {
    this.processed.set(rel, sig);
  }

  /**
   * Feed the current folder listing. Returns the files that are stable (unchanged for `debounceMs` and not modified within that
   * window) and not yet processed, how many are still settling or waiting, and the files that disappeared since the last call.
   */
  observe(files: FileStat[], now: number, debounceMs: number): { ready: FileStat[]; pending: number; removed: string[] } {
    const ready: FileStat[] = [];
    let pending = 0;
    const seen = new Set<string>();
    for (const f of files) {
      seen.add(f.rel);
      const sig = fileSig(f);
      const cur = this.tracked.get(f.rel);
      if (!cur || cur.sig !== sig) this.tracked.set(f.rel, { sig, changedAt: now });
      const t = this.tracked.get(f.rel)!;
      if (this.processed.get(f.rel) === sig) continue;
      const settled = now - t.changedAt >= debounceMs && now - f.mtimeMs >= debounceMs;
      if (settled) ready.push(f);
      else pending++;
    }
    const removed: string[] = [];
    for (const rel of [...this.tracked.keys()]) {
      if (!seen.has(rel)) {
        removed.push(rel);
        this.tracked.delete(rel);
        this.processed.delete(rel);
      }
    }
    return { ready, pending, removed };
  }

  processedAs(rel: string, sig: string): void {
    this.processed.set(rel, sig);
  }

  /** Make a file eligible again even though its signature is unchanged (e.g. its preferred twin disappeared). */
  forget(rel: string): void {
    this.processed.delete(rel);
  }
}

// ------------------------------------------------------------------ persisted state + log
export interface WatcherStatus {
  enabled: boolean;
  folder: string;
  lastScanAt: string | null;
  pending: number;
  lastError: string | null;
}

export interface WatcherEvent {
  id: number;
  at: string;
  kind: "added" | "updated" | "removed" | "renamed" | "unchanged" | "failed" | "info" | "error";
  path: string | null;
  sourceId: string | null;
  message: string | null;
}

export interface WatcherDetails extends WatcherStatus {
  paused: boolean;
  scanning: boolean;
  intervalSeconds: number;
  isLeader: boolean;
  lastChangeAt: string | null;
  events: WatcherEvent[];
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

async function logEvent(kind: WatcherEvent["kind"], rel: string | null, message: string, sourceId?: string | null): Promise<void> {
  await query("INSERT INTO kb_watch_events (kind, path, source_id, message) VALUES ($1, $2, $3, $4)", [kind, rel, sourceId ?? null, message.slice(0, 600)]).catch(() => undefined);
}

/** The contract the Knowledge UI / status strip uses. `enabled` is false when the watcher is switched off (env) or paused (UI). */
export async function watcherStatus(): Promise<WatcherStatus> {
  const row = await queryOne<{ last_scan_at: Date | null; pending: number; last_error: string | null; paused: boolean }>("SELECT last_scan_at, pending, last_error, paused FROM kb_watch_state WHERE id = 1").catch(() => null);
  return {
    enabled: env().KNOWLEDGE_WATCH && !(row?.paused ?? false),
    folder: "knowledge/sources",
    lastScanAt: iso(row?.last_scan_at ?? null),
    pending: row?.pending ?? 0,
    lastError: row?.last_error ?? null,
  };
}

export async function watcherDetails(eventLimit = 30): Promise<WatcherDetails> {
  const base = await watcherStatus();
  const row = await queryOne<{ paused: boolean; scanning: boolean; last_change_at: Date | null; heartbeat_at: Date | null; leader: string | null }>("SELECT paused, scanning, last_change_at, heartbeat_at, leader FROM kb_watch_state WHERE id = 1").catch(() => null);
  const events = await queryRows<{ id: string; at: Date; kind: WatcherEvent["kind"]; path: string | null; source_id: string | null; message: string | null }>("SELECT id, at, kind, path, source_id, message FROM kb_watch_events ORDER BY id DESC LIMIT $1", [eventLimit]).catch(() => []);
  const alive = !!row?.heartbeat_at && Date.now() - new Date(row.heartbeat_at).getTime() < Math.max(60_000, env().KNOWLEDGE_WATCH_INTERVAL_S * 4000);
  return {
    ...base,
    paused: row?.paused ?? false,
    scanning: row?.scanning ?? false,
    intervalSeconds: env().KNOWLEDGE_WATCH_INTERVAL_S,
    isLeader: alive,
    lastChangeAt: iso(row?.last_change_at ?? null),
    events: events.map((e) => ({ id: Number(e.id), at: new Date(e.at).toISOString(), kind: e.kind, path: e.path, sourceId: e.source_id, message: e.message })),
  };
}

export async function setWatcherPaused(paused: boolean): Promise<void> {
  await query("UPDATE kb_watch_state SET paused = $1 WHERE id = 1", [paused]);
  await logEvent("info", null, paused ? "Watching paused." : "Watching resumed.");
}

// ------------------------------------------------------------------ runtime
const tracker = new FileTracker();
/** Files the scanner ignored because a better-format twin provides the same book (quit.pdf next to quit.epub). */
const ignoredTwins = new Set<string>();

const repoRoot = () => path.dirname(path.resolve(env().KNOWLEDGE_DIR));

function listStats(): FileStat[] {
  const { files, unsupported } = listDropFiles(defaultDropDir());
  const out: FileStat[] = [];
  for (const f of [...files, ...unsupported]) {
    try {
      const st = fs.statSync(f.abs);
      out.push({ rel: f.rel, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      /* vanished between listing and stat */
    }
  }
  return out;
}

let ticking = false;
const instanceId = `${os.hostname()}:${process.pid}`;

export interface TickResult {
  ran: boolean;
  reason?: string;
  scanned: number;
  pending: number;
  outcomes: FileOutcome[];
}

const KIND: Partial<Record<FileOutcome["status"], WatcherEvent["kind"]>> = { added: "added", updated: "updated", failed: "failed", unsupported: "failed", partial: "info", ambiguous: "info", duplicate: "info" };

/**
 * One poll. Safe to call concurrently (in-process guard) and from any process (the folder scanner and the DB make it idempotent).
 * `force` ignores the debounce window for files that are at least a second old ("Scan now").
 */
export async function watcherTick(opts: { force?: boolean } = {}): Promise<TickResult> {
  if (ticking) return { ran: false, reason: "already running", scanned: 0, pending: 0, outcomes: [] };
  ticking = true;
  const startedAt = Date.now();
  try {
    const debounce = opts.force ? 1000 : Math.max(3000, Math.min(env().KNOWLEDGE_WATCH_INTERVAL_S * 1000, 20_000));
    const t = tracker;
    await query("UPDATE kb_watch_state SET scanning = true, heartbeat_at = now(), leader = $1 WHERE id = 1", [instanceId]);

    // files already indexed at their current size/mtime are known without hashing
    const known = await queryRows<{ local_path: string; file_sig: string }>("SELECT local_path, file_sig FROM knowledge_sources WHERE file_sig IS NOT NULL AND ingestion_status = 'ingested' AND local_path LIKE 'knowledge/sources/%'");
    const stats = listStats();
    const sigByRel = new Map(stats.map((f) => [f.rel, fileSig(f)]));
    for (const k of known) if (sigByRel.get(k.local_path) === k.file_sig) t.markProcessed(k.local_path, k.file_sig);

    const { ready, pending, removed } = t.observe(stats, Date.now(), debounce);
    // a file disappeared: ignored twins may now be the best copy of their book — look at them again
    if (removed.length) for (const rel of ignoredTwins) t.forget(rel);
    if (removed.length) ignoredTwins.clear();
    let outcomes: FileOutcome[] = [];
    let pendingAfter = pending;
    if (ready.length) {
      const report = await scanFolder({ onlyPaths: ready.map((f) => f.rel), unknown: "private", concurrency: 2 });
      outcomes = report.outcomes;
      const byRel = new Map(ready.map((f) => [f.rel, f]));
      for (const o of outcomes) {
        const f = byRel.get(o.path);
        if (!f) continue;
        t.processedAs(o.path, fileSig(f)); // never retry an unchanged file every poll (failures are shown; the queue retries partial embeds)
        if (o.status === "duplicate" && /^Ignored/.test(o.message ?? "")) ignoredTwins.add(o.path);
        if (o.sourceId && ["added", "updated", "unchanged", "partial"].includes(o.status)) await query("UPDATE knowledge_sources SET file_sig = $2 WHERE id = $1", [o.sourceId, fileSig(f)]).catch(() => undefined);
        const moved = o.status === "unchanged" && /moved\/renamed/i.test(o.message ?? "");
        const kind = moved ? "renamed" : KIND[o.status];
        if (kind) await logEvent(kind, o.path, o.title ? `${o.title}${o.message && kind !== "added" && kind !== "updated" ? ` — ${o.message}` : ""}` : (o.message ?? o.status), o.sourceId);
      }
      if (outcomes.some((o) => o.status === "added" || o.status === "updated")) await query("UPDATE kb_watch_state SET last_change_at = now() WHERE id = 1");
      pendingAfter = pending;
    }

    // removed / reappeared files → mark, never delete
    const owned = await queryRows<{ id: string; local_path: string; title: string; file_missing_at: Date | null }>("SELECT id, local_path, title, file_missing_at FROM knowledge_sources WHERE local_path LIKE 'knowledge/sources/%' AND deleted_at IS NULL AND (file_hash IS NOT NULL OR file_sig IS NOT NULL) AND ingestion_status IN ('ingested', 'partial')");
    for (const s of owned) {
      const exists = fs.existsSync(path.join(repoRoot(), s.local_path));
      if (!exists && !s.file_missing_at) {
        await query("UPDATE knowledge_sources SET file_missing_at = now() WHERE id = $1", [s.id]);
        await logEvent("removed", s.local_path, `File removed — "${s.title}" stays in your library until you remove it.`, s.id);
      } else if (exists && s.file_missing_at) {
        await query("UPDATE knowledge_sources SET file_missing_at = NULL WHERE id = $1", [s.id]);
        await logEvent("info", s.local_path, `File is back — "${s.title}".`, s.id);
      }
    }

    await processIngestionQueue().catch(() => undefined); // retries due embedding jobs
    const purged = await purgeSoftDeleted(60).catch(() => 0);
    if (purged) await logEvent("info", null, `Permanently removed ${purged} deleted source(s).`);
    await query("DELETE FROM kb_watch_events WHERE id < (SELECT COALESCE(max(id), 0) - 300 FROM kb_watch_events)").catch(() => undefined);

    await query("UPDATE kb_watch_state SET scanning = false, last_scan_at = now(), pending = $1, last_error = NULL, heartbeat_at = now() WHERE id = 1", [pendingAfter]);
    if (outcomes.length) logger().info({ files: outcomes.length, ms: Date.now() - startedAt }, "knowledge.watch");
    return { ran: true, scanned: ready.length, pending: pendingAfter, outcomes };
  } catch (e) {
    const message = (e as Error).message;
    if (/already running/i.test(message)) {
      await query("UPDATE kb_watch_state SET scanning = false WHERE id = 1").catch(() => undefined);
      return { ran: false, reason: "a folder scan is already running", scanned: 0, pending: 0, outcomes: [] };
    }
    logger().warn({ err: message }, "knowledge watcher tick failed");
    await query("UPDATE kb_watch_state SET scanning = false, last_error = $1, heartbeat_at = now() WHERE id = 1", [message.slice(0, 400)]).catch(() => undefined);
    await logEvent("error", null, message);
    throw e;
  } finally {
    ticking = false;
  }
}

/** "Scan now": works even while paused. */
export async function scanNow(): Promise<TickResult> {
  return watcherTick({ force: true });
}

// ------------------------------------------------------------------ leader election + loop
const LOCK_KEY = 727301;
let leaderClient: Client | null = null;

async function ensureLeader(): Promise<boolean> {
  try {
    if (leaderClient) {
      await leaderClient.query("SELECT 1"); // still connected ⇒ still holding the lock
      return true;
    }
    const c = new Client({ connectionString: env().DATABASE_URL });
    c.on("error", () => {
      leaderClient = null; // connection lost ⇒ the session lock is gone; try again next tick
    });
    await c.connect();
    const r = await c.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [LOCK_KEY]);
    if (!r.rows[0].ok) {
      await c.end().catch(() => undefined);
      return false;
    }
    leaderClient = c;
    return true;
  } catch {
    leaderClient = null;
    return false;
  }
}

/**
 * Starts the polling loop in this process (called once from instrumentation). Only one process holds the advisory lock and polls;
 * failures back off exponentially (max 5 min) and never crash the server.
 */
export function startWatcher(): void {
  const g = globalThis as unknown as { __pwWatcher?: { stop: () => void } };
  if (g.__pwWatcher) return;
  if (!env().KNOWLEDGE_WATCH) return;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let failures = 0;
  const base = Math.max(3, env().KNOWLEDGE_WATCH_INTERVAL_S) * 1000;
  const loop = async () => {
    if (stopped) return;
    let delay = base;
    try {
      const paused = (await queryOne<{ paused: boolean }>("SELECT paused FROM kb_watch_state WHERE id = 1"))?.paused ?? false;
      if (!paused && (await ensureLeader())) {
        await watcherTick();
        failures = 0;
      } else if (paused) {
        await query("UPDATE kb_watch_state SET heartbeat_at = now() WHERE id = 1").catch(() => undefined);
      }
    } catch {
      failures++;
      delay = Math.min(300_000, base * 2 ** Math.min(failures, 6));
    }
    if (!stopped) {
      timer = setTimeout(loop, delay);
      timer.unref?.();
    }
  };
  timer = setTimeout(loop, 5000);
  timer.unref?.();
  g.__pwWatcher = {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      void leaderClient?.end().catch(() => undefined);
      leaderClient = null;
      g.__pwWatcher = undefined;
    },
  };
}

export function stopWatcher(): void {
  (globalThis as unknown as { __pwWatcher?: { stop: () => void } }).__pwWatcher?.stop();
}
