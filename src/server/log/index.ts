import fs from "node:fs";
import path from "node:path";
import pino, { type Logger } from "pino";
import { dataPaths, env } from "@/server/config";

/**
 * Structured JSON logging to stdout + data/logs/app.log.
 * Privacy: never log message/context content. Log ids, counts, latencies, token usage and error messages only.
 * (`LOG_CONTENT=true` exists solely for local debugging and is used through `redactContent`.)
 */
const g = globalThis as unknown as { __pwLogger?: Logger; __pwLogDest?: { reopen: (file?: string) => void; flushSync?: () => void } };

export function logger(): Logger {
  if (!g.__pwLogger) {
    const streams: pino.StreamEntry[] = [{ stream: process.stdout }];
    try {
      const dir = dataPaths().logs;
      fs.mkdirSync(dir, { recursive: true });
      const dest = pino.destination({ dest: path.join(dir, "app.log"), sync: false, mkdir: true });
      g.__pwLogDest = dest as unknown as typeof g.__pwLogDest;
      streams.push({ stream: dest });
    } catch {
      /* logging to file is best-effort */
    }
    g.__pwLogger = pino({ level: env().LOG_LEVEL, base: { app: "project-wellbeing" } }, pino.multistream(streams));
  }
  return g.__pwLogger;
}

export function redactContent(text: string): string {
  return env().LOG_CONTENT ? text : `[redacted:${text.length} chars]`;
}

export function newRequestId(): string {
  return crypto.randomUUID();
}

export async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const t = performance.now();
  const value = await fn();
  return { value, ms: Math.round(performance.now() - t) };
}

/**
 * Size-based rotation of data/logs/app.log: app.log → app.log.1 → … → app.log.N (older ones deleted). Only app.log* is
 * touched — other files in the log directory (e.g. seed-ingest.log) belong to other components.
 */
export function rotateLogsIfNeeded(opts: { maxBytes?: number; keep?: number; dir?: string } = {}): { rotated: boolean; size: number } {
  const dir = opts.dir ?? dataPaths().logs;
  const maxBytes = opts.maxBytes ?? env().LOG_MAX_MB * 1024 * 1024;
  const keep = Math.max(1, opts.keep ?? env().LOG_KEEP_FILES);
  const file = path.join(dir, "app.log");
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { rotated: false, size: 0 };
  }
  if (maxBytes <= 0 || size < maxBytes) return { rotated: false, size };
  try {
    fs.rmSync(`${file}.${keep}`, { force: true });
    for (let i = keep - 1; i >= 1; i--) if (fs.existsSync(`${file}.${i}`)) fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`);
    fs.renameSync(file, `${file}.1`);
    g.__pwLogDest?.reopen(file); // pino keeps writing to the (new) app.log
    return { rotated: true, size };
  } catch {
    return { rotated: false, size };
  }
}

/** Flush buffered log lines (tests / shutdown). */
export function flushLogs(): void {
  try {
    g.__pwLogDest?.flushSync?.();
  } catch {
    /* nothing buffered */
  }
}
