import { AppError } from "@/server/errors";

export interface RetryOptions {
  retries?: number; // additional attempts after the first
  baseMs?: number;
  maxMs?: number;
  signal?: AbortSignal;
  shouldRetry?: (err: unknown) => boolean;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
}

export function isTransientError(err: unknown): boolean {
  // Our own AppErrors (e.g. "no API key configured", status 503) are deliberate, final outcomes — never retry them.
  if (err instanceof AppError) return false;
  const e = err as { status?: number; code?: string; name?: string; message?: string };
  if (e?.name === "AbortError") return false;
  // Out of credit / billing limit is a 429 that no amount of waiting fixes — fail fast with the real reason.
  const body = e as { code?: string; type?: string; error?: { code?: string; type?: string } };
  if ([body?.code, body?.type, body?.error?.code, body?.error?.type].includes("insufficient_quota")) return false;
  if (typeof e?.status === "number") return e.status === 408 || e.status === 409 || e.status === 429 || e.status >= 500;
  const code = e?.code ?? "";
  if (["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"].includes(code)) return true;
  return /fetch failed|network|socket hang up|timed? ?out|Connection error/i.test(e?.message ?? "");
}

/** Exponential backoff with full jitter. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const { retries = 3, baseMs = 500, maxMs = 8000, shouldRetry = isTransientError } = opts;
  let attempt = 0;
  for (;;) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= retries || !shouldRetry(err) || opts.signal?.aborted) throw err;
      const delay = Math.round(Math.random() * Math.min(maxMs, baseMs * 2 ** attempt));
      opts.onRetry?.(err, attempt + 1, delay);
      await new Promise((r) => setTimeout(r, delay));
      attempt += 1;
    }
  }
}
