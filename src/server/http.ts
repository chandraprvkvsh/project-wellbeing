import { NextResponse, type NextRequest } from "next/server";
import { ZodError, type ZodType } from "zod";
import { AppError, isAppError } from "@/server/errors";
import { env } from "@/server/config";
import { toDbAppError } from "@/server/db";
import { getSettings } from "@/server/settings";
import { logger, newRequestId } from "@/server/log";
import { cleanDeep, redactSecrets } from "@/server/util/sanitize";

export interface RouteContext<P = Record<string, string>> {
  params: Promise<P>;
}
export interface HandlerArgs<P> {
  req: NextRequest;
  params: P;
  requestId: string;
}

// ---- local rate limiting (fixed window per client + route) ----------------------------------------------------
// X-Forwarded-For is spoofable, so a client can pick its own bucket (this is a runaway-loop safeguard, not an access
// control). What must NOT be unbounded is memory: the map is capped, so it stays small however many keys arrive.
const MAX_BUCKETS = 2000;
const buckets = new Map<string, { count: number; reset: number }>();
export function rateLimit(key: string, limit: number, now = Date.now()): void {
  const b = buckets.get(key);
  if (!b || b.reset < now) {
    if (!b && buckets.size >= MAX_BUCKETS) {
      for (const [k, v] of buckets) if (v.reset < now) buckets.delete(k);
      // still full of live windows: evict the oldest entries (Map iterates in insertion order)
      for (const k of buckets.keys()) {
        if (buckets.size < MAX_BUCKETS) break;
        buckets.delete(k);
      }
    }
    buckets.set(key, { count: 1, reset: now + 60_000 });
    return;
  }
  b.count += 1;
  if (b.count > limit) throw new AppError("rate_limited", "Too many requests. Please slow down.");
}
export function rateLimitBucketCount(): number {
  return buckets.size;
}
const normalizePath = (p: string) => p.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id").slice(0, 120);

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * DNS-rebinding defence: the app has no login (it binds to localhost), so a hostile web page could re-point its own
 * domain at 127.0.0.1 and then talk to the API as "same origin". Only loopback (plus ALLOWED_HOSTS) Host headers pass.
 */
function assertAllowedHost(req: NextRequest): void {
  const raw = req.headers.get("host") ?? new URL(req.url).host;
  const hostname = raw.startsWith("[") ? raw.slice(0, raw.indexOf("]") + 1) : raw.split(":")[0];
  if (LOOPBACK.has(hostname.toLowerCase())) return;
  const extra = env().ALLOWED_HOSTS.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (extra.includes(raw.toLowerCase()) || extra.includes(hostname.toLowerCase())) return;
  throw new AppError("forbidden", "Host not allowed. Open the app via http://localhost:3000.");
}

/** CSRF protection for a cookie-less local app: browsers always send Origin on cross-site writes. */
function assertSameOrigin(req: NextRequest): void {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  const origin = req.headers.get("origin");
  if (!origin) return; // non-browser clients (curl, tests, CLI)
  const host = req.headers.get("host") ?? new URL(req.url).host;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new AppError("forbidden", "Invalid origin.");
  }
  if (originHost !== host) throw new AppError("forbidden", "Cross-origin request blocked.");
}

export function errorResponse(e: unknown, requestId: string): NextResponse {
  if (e instanceof ZodError) {
    return NextResponse.json(
      { error: { code: "validation_failed", message: "Invalid request.", details: e.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, requestId },
      { status: 422 },
    );
  }
  if (isAppError(e)) {
    return NextResponse.json({ error: { code: e.code, message: e.message, details: e.details }, requestId }, { status: e.status });
  }
  const pgCode = (e as { code?: string })?.code;
  // Postgres 22P02 = malformed uuid/enum/number in a path or query parameter → a client error, not a server fault.
  if (pgCode === "22P02") return NextResponse.json({ error: { code: "bad_request", message: "Invalid identifier." }, requestId }, { status: 400 });
  if (pgCode === "22021" || pgCode === "22P05" || pgCode === "22026") return NextResponse.json({ error: { code: "bad_request", message: "The text contains characters that cannot be stored." }, requestId }, { status: 400 });
  // 23505 unique violation / 23503 foreign-key violation: a race with another request or a just-deleted parent.
  if (pgCode === "23505") return NextResponse.json({ error: { code: "conflict", message: "That item already exists." }, requestId }, { status: 409 });
  if (pgCode === "23503") return NextResponse.json({ error: { code: "conflict", message: "That item was changed or deleted in the meantime. Refresh and try again." }, requestId }, { status: 409 });
  const infra = toDbAppError(e);
  if (infra) {
    logger().warn({ requestId, code: infra.code, err: redactSecrets((e as Error)?.message) }, "database infrastructure error");
    return NextResponse.json({ error: { code: infra.code, message: infra.message }, requestId }, { status: infra.status });
  }
  // never leak stack traces, SQL or file paths to the client
  logger().error({ requestId, err: redactSecrets((e as Error)?.message), stack: redactSecrets((e as Error)?.stack) }, "unhandled route error");
  return NextResponse.json({ error: { code: "internal", message: "Something went wrong. Your data is safe." }, requestId }, { status: 500 });
}

/** The private-documents library is dormant: its routes do no work (no fetch, no ingest) unless it is enabled. */
export async function requireLibrary(): Promise<void> {
  if (env().AI_PROVIDER === "openai" && (await getSettings()).ragEnabled) return;
  throw new AppError("library_disabled", "The private documents library is off. Enable it (openai adapter, RAG_ENABLED and the Settings switch) to use this route.");
}

/**
 * Wrap a route handler: request id, origin check, rate limit, zod/AppError → JSON error mapping.
 * Usage:  export const GET = route<{id:string}>(async ({ req, params }) => ({ ...json }));
 * Return a plain object/array (→ 200 JSON), a NextResponse/Response (passed through), or undefined (→ 204).
 */
export function route<P = Record<string, string>>(
  handler: (args: HandlerArgs<P>) => Promise<unknown> | unknown,
  opts: { rateLimit?: number } = {},
): {
  (req: NextRequest): Promise<Response>;
  (req: NextRequest, ctx: RouteContext<P>): Promise<Response>;
} {
  return async (req: NextRequest, ctx?: RouteContext<P>): Promise<Response> => {
    const requestId = req.headers.get("x-request-id") ?? newRequestId();
    const started = performance.now();
    try {
      assertAllowedHost(req);
      assertSameOrigin(req);
      if (new URL(req.url).pathname.startsWith("/api/knowledge/")) await requireLibrary();
      const client = (req.headers.get("x-forwarded-for") ?? "local").slice(0, 64);
      rateLimit(`${client}:${req.method}:${normalizePath(new URL(req.url).pathname)}`, opts.rateLimit ?? env().RATE_LIMIT_PER_MINUTE);
      const params = (ctx?.params ? await ctx.params : {}) as P;
      const out = await handler({ req, params, requestId });
      let res: Response;
      if (out instanceof Response) res = out;
      else if (out === undefined) res = new NextResponse(null, { status: 204 });
      else res = NextResponse.json(out);
      res.headers.set("x-request-id", requestId);
      logger().info({ requestId, method: req.method, path: new URL(req.url).pathname, status: res.status, ms: Math.round(performance.now() - started) }, "request");
      return res;
    } catch (e) {
      logger().warn({ requestId, method: req.method, path: new URL(req.url).pathname, err: redactSecrets((e as Error)?.message) }, "request failed");
      return errorResponse(e, requestId);
    }
  };
}

/**
 * Reads a JSON body with a size cap (default MAX_JSON_BODY_KB) and cleans every string in it (NUL bytes, lone
 * surrogates and control characters are removed at the edge; Postgres would reject them later).
 */
export async function parseJson<T>(req: NextRequest, schema: ZodType<T>, opts: { maxBytes?: number } = {}): Promise<T> {
  const max = opts.maxBytes ?? env().MAX_JSON_BODY_KB * 1024;
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > max) throw new AppError("payload_too_large", `Request is too large (limit ${Math.round(max / 1024)} KB).`);
  let text: string;
  try {
    text = await req.text();
  } catch {
    throw new AppError("bad_request", "Could not read the request body.");
  }
  if (text.length > max) throw new AppError("payload_too_large", `Request is too large (limit ${Math.round(max / 1024)} KB).`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new AppError("bad_request", "Request body must be valid JSON.");
  }
  return schema.parse(cleanDeep(body));
}

export function parseQuery<T>(req: NextRequest, schema: ZodType<T>): T {
  const raw = new URL(req.url).searchParams;
  // bound the work an abusive query string can cause: ≤ 40 params, each ≤ 2000 chars
  const entries = [...raw.entries()].slice(0, 40).map(([k, v]) => [k.slice(0, 80), cleanDeep(v).slice(0, 2000)] as const);
  return schema.parse(Object.fromEntries(entries));
}

/** Server-Sent Events helper. `send` serialises one typed event; `close` ends the stream. */
export function sseResponse(run: (send: (event: unknown) => void, signal: AbortSignal) => Promise<void>, requestId: string): Response {
  const enc = new TextEncoder();
  const ac = new AbortController();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stopHeartbeat = () => { if (heartbeat) clearInterval(heartbeat); heartbeat = undefined; };
  const stream = new ReadableStream({
    async start(controller) {
      heartbeat = setInterval(() => {
        try { controller.enqueue(enc.encode(": heartbeat\n\n")); }
        catch { stopHeartbeat(); ac.abort(); }
      }, 15000);
      const send = (event: unknown) => {
        try {
          controller.enqueue(enc.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          /* client went away */
        }
      };
      try {
        await run(send, ac.signal);
      } catch (e) {
        const infra = toDbAppError(e);
        const known = isAppError(e) ? e : infra;
        send({ type: "error", code: known ? known.code : "internal", message: known ? known.message : "Something went wrong. Your data is safe." });
        logger().error({ requestId, err: (e as Error)?.message }, "sse run failed");
      } finally {
        stopHeartbeat();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
    cancel() {
      stopHeartbeat();
      ac.abort();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "x-request-id": requestId, "X-Accel-Buffering": "no" },
  });
}
