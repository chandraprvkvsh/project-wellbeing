import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import type { LookupFunction } from "node:net";
import { assertPublicUrl, isBlockedIp } from "@/server/rag/ssrf";

export { assertPublicUrl, isBlockedIp };

export const USER_AGENT = "ProjectWellbeing/0.1 (local personal knowledge base; respects robots.txt)";
export const MAX_DOWNLOAD_BYTES = 80 * 1024 * 1024;

/** DNS lookup that refuses non-public answers. Used as the socket's `lookup`, so the address that is validated IS the one connected to. */
const safeLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true, verbatim: true }, (err, addresses) => {
    const list = (addresses ?? []) as dns.LookupAddress[];
    if (err) return callback(err, "", 4);
    if (!list.length || list.some((a) => isBlockedIp(a.address))) return callback(Object.assign(new Error("Refusing to fetch a private network address"), { code: "EBLOCKED" }), "", 4);
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    callback(null, list[0].address, list[0].family);
  });
};

export interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** true when the body was cut at `maxBytes` (only for `allowTruncate`). */
  truncated: boolean;
}

/**
 * One HTTP(S) request (no redirects) with a pinned, validated address, a hard size cap and a total timeout.
 * Never follows redirects itself — callers re-validate every hop.
 */
export function httpGet(url: URL, opts: { headers?: Record<string, string>; maxBytes: number; timeoutMs: number; allowTruncate?: boolean }): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    let settled = false;
    const done = (fn: () => void) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fn();
      }
    };
    const req = mod.request(
      url,
      { method: "GET", headers: { "User-Agent": USER_AGENT, "Accept-Encoding": "gzip, identity", ...(opts.headers ?? {}) }, lookup: safeLookup },
      (res) => {
        // Defence in depth: the socket really is connected to a public address.
        const remote = res.socket?.remoteAddress;
        if (remote && isBlockedIp(remote)) {
          res.destroy();
          return done(() => reject(new Error("Refusing to fetch a private network address")));
        }
        const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase();
        let stream: NodeJS.ReadableStream = res;
        if (encoding === "gzip" || encoding === "x-gzip") stream = res.pipe(zlib.createGunzip());
        else if (encoding && encoding !== "identity") {
          res.destroy();
          return done(() => reject(new Error(`Unsupported content encoding: ${encoding}`)));
        }
        const declared = Number(res.headers["content-length"] ?? 0);
        if (!encoding && declared > opts.maxBytes && !opts.allowTruncate) {
          res.destroy();
          return done(() => reject(new Error(`File too large (${declared} bytes)`)));
        }
        const chunks: Buffer[] = [];
        let total = 0;
        stream.on("data", (c: Buffer) => {
          total += c.length;
          if (total > opts.maxBytes) {
            if (opts.allowTruncate) {
              chunks.push(c.subarray(0, c.length - (total - opts.maxBytes)));
              res.destroy();
              return done(() => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks), truncated: true }));
            }
            res.destroy();
            return done(() => reject(new Error(`File exceeds the ${Math.round(opts.maxBytes / 1048576)} MB download limit`)));
          }
          chunks.push(c);
        });
        stream.on("end", () => done(() => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks), truncated: false })));
        stream.on("error", (e) => done(() => reject(e)));
        res.on("error", (e) => done(() => reject(e)));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      done(() => reject(new Error("Download timed out")));
    }, opts.timeoutMs);
    req.on("error", (e) => done(() => reject(e)));
    req.end();
  });
}

interface RobotsRules {
  allow: string[];
  disallow: string[];
}
const robotsCache = new Map<string, { at: number; rules: RobotsRules }>();

export function parseRobots(text: string, agent = "projectwellbeing"): RobotsRules {
  const groups: Array<{ agents: string[]; allow: string[]; disallow: string[] }> = [];
  let cur: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === "user-agent") {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], allow: [], disallow: [] };
        groups.push(cur);
      }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (!cur) continue;
      if (key === "allow" && val) cur.allow.push(val);
      if (key === "disallow" && val) cur.disallow.push(val);
    }
  }
  const specific = groups.find((g) => g.agents.some((a) => a !== "*" && agent.includes(a)));
  const star = groups.find((g) => g.agents.includes("*"));
  const g = specific ?? star;
  return { allow: g?.allow ?? [], disallow: g?.disallow ?? [] };
}

export function robotsAllows(rules: RobotsRules, pathAndQuery: string): boolean {
  const match = (pattern: string) => {
    // robots.txt is attacker-controlled. Never compile its wildcards into a
    // backtracking regex: (*a){20}b can block the event loop indefinitely.
    const anchored = pattern.endsWith('$');
    const pieces = (anchored ? pattern.slice(0, -1) : pattern).split('*');
    let offset = 0;
    for (let i = 0; i < pieces.length; i++) {
      const part = pieces[i];
      if (i === 0) {
        if (!pathAndQuery.startsWith(part)) return false;
        offset = part.length;
      } else if (i === pieces.length - 1 && anchored) {
        return pathAndQuery.endsWith(part) && pathAndQuery.length - part.length >= offset;
      } else if (part) {
        const at = pathAndQuery.indexOf(part, offset);
        if (at < 0) return false;
        offset = at + part.length;
      }
    }
    return !anchored || offset === pathAndQuery.length;
  };
  let best = { len: -1, allow: true };
  for (const p of rules.disallow) if (match(p) && p.length > best.len) best = { len: p.length, allow: false };
  for (const p of rules.allow) if (match(p) && p.length >= best.len) best = { len: p.length, allow: true };
  return best.allow;
}

async function checkRobots(u: URL): Promise<void> {
  const origin = u.origin;
  let hit = robotsCache.get(origin);
  if (!hit || Date.now() - hit.at > 3600_000) {
    let rules: RobotsRules = { allow: [], disallow: [] };
    try {
      const res = await httpGet(new URL("/robots.txt", origin), { maxBytes: 512 * 1024, timeoutMs: 10_000, allowTruncate: true });
      if (res.status >= 200 && res.status < 300) rules = parseRobots(res.body.toString("utf8"));
    } catch {
      /* no robots.txt reachable ⇒ allowed */
    }
    hit = { at: Date.now(), rules };
    robotsCache.set(origin, hit);
  }
  if (!robotsAllows(hit.rules, u.pathname + u.search)) throw new Error(`robots.txt of ${u.host} disallows automated retrieval of ${u.pathname}`);
}

const OK_TYPES = /^(text\/|application\/(pdf|epub\+zip|xml|xhtml\+xml|vnd\.openxmlformats-officedocument\.wordprocessingml\.document|octet-stream))/i;

/** Polite public fetch: SSRF-safe (validated + pinned address, every redirect re-validated), robots-aware, size/time limited, content-type checked. Never bypasses paywalls. */
export async function fetchPublic(url: string, opts: { maxBytes?: number; timeoutMs?: number } = {}): Promise<{ buffer: Buffer; contentType: string; finalUrl: string }> {
  const max = opts.maxBytes ?? MAX_DOWNLOAD_BYTES;
  let u = await assertPublicUrl(url);
  for (let hop = 0; hop <= 5; hop++) {
    await checkRobots(u);
    const res = await httpGet(u, { maxBytes: max, timeoutMs: opts.timeoutMs ?? 60_000, headers: { Accept: "text/html,text/plain,application/pdf,application/xml,application/epub+zip;q=0.9,*/*;q=0.5" } });
    const loc = res.headers.location;
    if (res.status >= 300 && res.status < 400 && loc) {
      if (hop === 5) break;
      u = await assertPublicUrl(new URL(String(loc), u).toString());
      continue;
    }
    if (res.status === 401 || res.status === 402 || res.status === 403) throw new Error(`Access denied (${res.status}) — not openly accessible, refusing to circumvent. Upload your own copy instead.`);
    if (res.status < 200 || res.status >= 300) throw new Error(`Download failed: HTTP ${res.status}`);
    const contentType = String(res.headers["content-type"] ?? "application/octet-stream").split(";")[0].trim();
    if (!OK_TYPES.test(contentType)) throw new Error(`Unsupported content type: ${contentType}`);
    return { buffer: res.body, contentType, finalUrl: u.toString() };
  }
  throw new Error("Too many redirects");
}

export interface ProbeResult {
  ok: boolean;
  status: number;
  contentType: string;
  contentLength: number | null;
  head: Buffer;
  finalUrl: string;
  error?: string;
}

/** Polite availability check: robots-aware, SSRF-safe, fetches only the first 4 KB (Range). Used to verify catalogue URLs. */
export async function probePublic(url: string, timeoutMs = 30_000): Promise<ProbeResult> {
  try {
    let u = await assertPublicUrl(url);
    for (let hop = 0; hop <= 5; hop++) {
      await checkRobots(u);
      const res = await httpGet(u, { maxBytes: 4096, timeoutMs, allowTruncate: true, headers: { Range: "bytes=0-4095" } });
      const loc = res.headers.location;
      if (res.status >= 300 && res.status < 400 && loc) {
        if (hop === 5) break;
        u = await assertPublicUrl(new URL(String(loc), u).toString());
        continue;
      }
      const range = String(res.headers["content-range"] ?? "").match(/\/(\d+)$/);
      const length = range ? Number(range[1]) : Number(res.headers["content-length"] ?? NaN);
      return { ok: res.status >= 200 && res.status < 300, status: res.status, contentType: String(res.headers["content-type"] ?? "").split(";")[0].trim(), contentLength: Number.isFinite(length) ? length : null, head: res.body.subarray(0, 4096), finalUrl: u.toString() };
    }
    return { ok: false, status: 0, contentType: "", contentLength: null, head: Buffer.alloc(0), finalUrl: url, error: "Too many redirects" };
  } catch (e) {
    return { ok: false, status: 0, contentType: "", contentLength: null, head: Buffer.alloc(0), finalUrl: url, error: (e as Error).message };
  }
}
