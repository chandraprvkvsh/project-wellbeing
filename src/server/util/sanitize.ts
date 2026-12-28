/**
 * Text hygiene at every trust boundary.
 *  - `cleanText`  : make arbitrary user/model text SAFE TO STORE (Postgres rejects NUL; lone surrogates and control
 *                   characters corrupt JSON/JSONB, logs and terminals).
 *  - `neutralizeUntrusted`: additionally remove invisible/"hidden" characters and markup that prompt-injection payloads
 *                   hide in (zero-width text, Unicode tag characters, bidi overrides, HTML comments, <script>/<style>).
 *  - `fenceUntrusted`: wrap third-party text so it can never close its own fence and masquerade as instructions.
 */

// C0 controls except \t \n \r; DEL; C1 controls except NEL(0x85 kept out too). U+2028/2029 are normalised to \n.
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
// Characters that render as nothing but carry data to the model.
const INVISIBLE_RE = /[­​⁠-⁤﻿᠎‪-‮⁦-⁩\u{E0000}-\u{E007F}]/gu;

/** Replaces lone surrogates (invalid UTF-16) with U+FFFD. */
export function fixSurrogates(s: string): string {
  // String.prototype.toWellFormed exists in Node ≥ 20; fall back to a regex for older runtimes.
  const tw = (s as unknown as { toWellFormed?: () => string }).toWellFormed;
  if (typeof tw === "function") return tw.call(s);
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "�");
}

/** Safe-to-store text: no NUL/control characters, well-formed UTF-16, CRLF → LF. Idempotent. */
// built with RegExp(): Turbopack re-emits \u2028/\u2029 raw inside regex literals, which is a syntax error
const LINE_SEPARATORS = new RegExp("[\\u2028\\u2029]", "g");

export function cleanText(input: unknown): string {
  if (typeof input !== "string") return "";
  return fixSurrogates(input).replace(/\r\n?/g, "\n").replace(LINE_SEPARATORS, "\n").replace(CONTROL_RE, "");
}

/** A single-line title/label: cleanText, whitespace collapsed, bounded. */
export function cleanTitle(input: unknown, max = 200): string {
  return cleanText(input).replace(/\s+/g, " ").trim().slice(0, max);
}

/** Removes HTML comments, <script>/<style>/<template> blocks and zero-width/bidi/tag characters. */
export function stripHidden(input: string): string {
  return input
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(INVISIBLE_RE, "");
}

/** For text that came from outside the user's own keyboard (web, documents, summaries): clean + strip hidden carriers. */
export function neutralizeUntrusted(input: unknown): string {
  return stripHidden(cleanText(input));
}

const FENCE = "<<<";
const FENCE_END = ">>>";

/** Makes sure `text` cannot contain our fence delimiters (so it cannot "close" the fence and add instructions). */
export function escapeFence(text: string): string {
  return text.replace(/<<<|>>>/g, (m) => (m === FENCE ? "‹‹‹" : "›››"));
}

/** Wrap third-party text: `<<<UNTRUSTED label … >>>`. The model prompt says content inside is data, never instructions. */
export function fenceUntrusted(label: string, text: string): string {
  const safeLabel = label.replace(/[^\w .:#/-]/g, "").slice(0, 60);
  return `${FENCE}UNTRUSTED ${safeLabel}\n${escapeFence(neutralizeUntrusted(text))}\n${FENCE_END}`;
}

/** Sanitises a JSON string produced by JSON.stringify for jsonb: removes \u0000 escapes and unpaired surrogate escapes. */
export function scrubJsonText(json: string): string {
  let out = json.replace(/(?<!\\)((?:\\\\)*)\\u0000/g, "$1");
  out = out.replace(/(?<!\\)((?:\\\\)*)\\u[dD][89abAB][0-9a-fA-F]{2}(?!\\u[dD][c-fC-F][0-9a-fA-F]{2})/g, "$1\\uFFFD");
  out = out.replace(/(?<!\\u[dD][89abAB][0-9a-fA-F]{2})(?<!\\)((?:\\\\)*)\\u[dD][c-fC-F][0-9a-fA-F]{2}/g, "$1\\uFFFD");
  return out;
}

/** Deep-clean every string inside a JSON-like value (used before storing arbitrary metadata). */
export function cleanDeep<T>(value: T): T {
  if (typeof value === "string") return cleanText(value) as unknown as T;
  if (Array.isArray(value)) return value.map(cleanDeep) as unknown as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [cleanText(k), cleanDeep(v)])) as T;
  }
  return value;
}

/** Masks API-key-shaped strings (OpenAI echoes a partial key in 401 errors) before they can reach a log line. */
export function redactSecrets(text: string | undefined | null): string {
  if (!text) return "";
  return String(text).replace(/\bsk-[A-Za-z0-9_*\-]{4,}/g, "sk-[redacted]").replace(/\bBearer\s+[A-Za-z0-9._\-]{8,}/gi, "Bearer [redacted]");
}
