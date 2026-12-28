import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { domainToUnicode } from "node:url";
import { linkifyCitations } from "@/lib/citations";
import type { EvidenceItem } from "@/shared/types";

export interface CitationCheck {
  /** Labels cited in the answer that map to evidence the model actually received. */
  valid: string[];
  /** Cited labels with NO matching evidence — fabricated; removed from the saved answer. */
  invalid: string[];
  /** Links/images removed because they could leak private context (or load remote content). */
  removedLinks: Array<{ url: string; reason: "private_data_in_url" | "remote_image" | "unscannable_output" }>;
}

const LABEL = /^[PMCKUW]\d{1,3}$/;

/**
 * Verifies every inline citation label against the labels issued during this request. Labels that were never issued
 * (a hallucinated [K99]) are stripped: the product rule is "never show fabricated citations".
 */
export function checkCitations(text: string, issued: Iterable<string>): { text: string; valid: string[]; invalid: string[] } {
  const ok = new Set(issued);
  const valid = new Set<string>();
  const invalid = new Set<string>();
  const out = text.replace(/\[([^\]\n]{1,80})\](?!\()/g, (whole, inner: string) => {
    const toks = inner.split(/\s*[,;]\s*|\s+/).filter(Boolean);
    if (!toks.length || !toks.every((t) => LABEL.test(t))) return whole; // not a citation (e.g. "[see below]")
    const keep: string[] = [];
    for (const t of toks) {
      if (ok.has(t)) {
        valid.add(t);
        keep.push(t);
      } else invalid.add(t);
    }
    return keep.length ? `[${keep.join(", ")}]` : "";
  });
  // tidy the whitespace a removed citation leaves behind: "word [K99]." → "word."
  const tidy = invalid.size ? out.replace(/ +([.,;:!?])/g, "$1").replace(/[ \t]{2,}/g, " ") : out;
  return { text: tidy, valid: [...valid], invalid: [...invalid] };
}

// Match the answer renderer's Markdown/GFM destination parsing, including entities,
// escaped punctuation, reference definitions and automatic links.
const markdown = unified().use(remarkParse).use(remarkGfm);
const MAX_URL_CHARS = 16_384;
const MAX_DECODE_PASSES = 8;
// Resource bounds. The Markdown parser is quadratic on some degenerate inputs and the filter runs on the server's
// event loop, so everything it consumes is capped; exceeding any cap fails closed (see failClosed()).
const MAX_TEXT_CHARS = 60_000;
const MAX_EMPHASIS_DELIMITERS = 2_500; // * _ ~ in the whole answer
const MAX_OPEN_BRACKETS = 800; // [ in the whole answer (many reference/footnote definitions are quadratic)
// The parser is superlinear in the length of a bracket span (link text, image alt, reference label, definition label,
// footnote label) and in the number of lines (nested lists, multiline labels), so those are bounded directly.
const MAX_BRACKET_SPAN = 2_048; // characters from a [ to its matching ] (or to the end of the text if it never closes)
const MAX_LINES = 2_000; // \n, \r\n or lone \r terminators + 1
const MAX_LIST_INDENT = 48; // columns of indentation before a list marker (about a dozen nesting levels)
const MAX_CLOSE_BRACKETS = 800; // unmatched "]" are not free: each one searches the parser's pending events
const MAX_CONTAINERS_PER_LINE = 8; // block quote / list markers chained at the start of one line
const MAX_CONTAINERS_TOTAL = 1_500; // ... and across the whole answer
// "<!" and "<?" open comments, declarations, CDATA and processing instructions; an unterminated one rescans to the end of
// the text, so n of them cost n x length (measured at 12,000 chars: "a<!--" repeated 1.8 s, "a<?" 2.8 s, "a<![CDATA[" 0.9 s).
const MAX_ANGLE_DECLARATIONS = 300;
// Other "<" (generics, comparisons, tags, autolinks) are cheap one by one (12,000 "<a>" cost about 0.1 s) but raw-HTML
// attribute scanning is superlinear in their number: 2,415 repeats of "\\<a href=_" (31 KB) cost 0.3-0.5 s per parse (a
// fuzz find), 1,000 about 0.1 s. Code-heavy answers (generics, JSX) stay well under 1,000.
const MAX_ANGLE_BRACKETS = 1_000;
const MAX_LITERAL_STARTS = 1_500; // "@", "www.", "http" and "://": GFM autolink-literal detection is quadratic in their number
const MAX_ENTITIES = 1_000; // "&": character references
const MAX_PIPES = 2_000; // table cell scanning combined with escapes is superlinear
const MAX_BACKSLASHES = 10_000; // a backslash alone is linear (LaTeX, Windows paths); the superlinear mixes need pipes or brackets, which are capped
const MAX_BACKTICKS = 4_000; // code-span matching is quadratic in the number of backtick runs
const MAX_LINK_NODES = 500; // links, images and definitions
const MAX_TOTAL_URL_CHARS = 262_144; // destinations inspected per answer
const MAX_PHRASES = 100_000;
const MAX_NUMBERS = 5_000;
const MAX_NEEDLES = 20_000;
const MAX_PRIVATE_CHARS = 4_000_000;
const MAX_NEEDLE_CHARS = 128;
// GFM autolink-literal detection (www., http, e-mail) rescans backwards over the run of address characters it sits in,
// so the cost is about (number of "." "+" "-" "!" in a run) x (length of the run): an unbroken run of 16,000 dots took
// 230 ms and one of 59,900 about 3 s, in the filter and in the browser alike. A run of letters and digits alone is linear
// (a 16 KB destination is fine), so only the special characters in one run are counted. At 500 the worst case is
// about 500 x 60,000 steps (tens of ms). Real prose, code and URLs never have this many in one unbroken run.
const MAX_RUN_SPECIALS = 500;
// A thematic break written with spaced markers ("- - - -", "* * *"): not a list, so it is not counted as nesting.
const SPACED_RULE = /([-*])(?:[ \t]*\1){2,}[ \t]*(?=[\r\n]|$)/y;

class LimitError extends Error {}

/** Lowercase, compatibility-fold (fullwidth etc.), drop combining marks and invisible format characters. */
const fold = (s: string) => s.normalize("NFKD").replace(/[\p{M}\p{Cf}]/gu, "").normalize("NFKC").toLowerCase();
const squash = (folded: string) => folded.replace(/[^\p{L}\p{N}]/gu, "");

export interface PrivateNeedles {
  /** Spaced 3-word phrases (kept for inspection). */
  phrases: Set<string>;
  /** Digit runs (5+ digits) from phone/ID/amount-like text. */
  numbers: Set<string>;
  /** Squashed (letters and digits only) strings that must not appear in a destination: phrases, emails, secrets. */
  squashed: Set<string>;
  /** True when a cap was hit; the caller then fails closed instead of trusting an incomplete needle set. */
  overflow: boolean;
}

const EMAIL = /[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}.-]{1,255}\.\p{L}{2,24}/gu;
const LABELLED_SECRET = /\b(?:pass(?:word|phrase|code)?|pwd|pin|secret|token|api[ _-]?key)s?(?:\s+is|\s*[:=])\s*["'`]?([^\s"'`]{5,128})/giu;
const PASSWORD_LABEL = /^(?:pass|pwd)/i;
const NUMBER_PLAIN = /\d[\d,. ]{4,}\d/g;
const NUMBER_FORMATTED = /\d[\d,. \-()/+]{5,}\d/g;
const TOKEN = /[A-Za-z0-9_\-+=.]{16,200}/g;
const KNOWN_SECRET_PREFIX = /^(?:(?:sk|pk|rk)[-_][A-Za-z0-9_-]{10,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{12,}|xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_.-]+|AIza[0-9A-Za-z_-]{20,})$/;

function credentialLike(token: string): boolean {
  if (KNOWN_SECRET_PREFIX.test(token)) return true;
  if (/^[0-9a-f]{32,}$/i.test(token)) return true; // hash / hex key
  // Mixed upper, lower and digits with no word separators: random-looking, not prose or a slug.
  return /^[A-Za-z0-9+=_-]{16,}$/.test(token) && /[a-z]/.test(token) && /[A-Z]/.test(token) && /\d/.test(token);
}

/**
 * Needles from private text; if a destination carries one of them it is leaking context. Everything is compared after
 * Unicode folding with separators removed. Sources: 3-word phrases, digit runs (5+ digits, also with - ( ) / + separators
 * when 7+), email addresses and their local parts, values introduced by "password is" / "token:" style labels, and
 * single tokens that are clearly credential-like (known key prefixes, hashes, long mixed-case+digit strings).
 * Ordinary words are never needles on their own. Size is capped; hitting a cap sets `overflow`.
 */
export function privateNeedles(texts: string[]): PrivateNeedles {
  const out: PrivateNeedles = { phrases: new Set(), numbers: new Set(), squashed: new Set(), overflow: false };
  let consumed = 0;
  const addSquashed = (value: string, min: number) => {
    const q = squash(fold(value)).slice(0, MAX_NEEDLE_CHARS);
    if (q.length < min) return;
    if (out.squashed.size >= MAX_NEEDLES) out.overflow = true;
    else out.squashed.add(q);
  };
  const addNumber = (all: string) => {
    if (all.length < 5) return;
    const digits = all.slice(0, MAX_NEEDLE_CHARS); // a longer number is matched by its first 128 digits
    if (out.numbers.size >= MAX_NUMBERS) out.overflow = true;
    else out.numbers.add(digits);
  };
  for (const raw of texts) {
    if (typeof raw !== "string") continue;
    consumed += raw.length;
    if (consumed > MAX_PRIVATE_CHARS) {
      out.overflow = true;
      break;
    }
    const t = fold(raw);
    const w = t.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
    for (let i = 0; i + 2 < w.length; i++) {
      const p = `${w[i]} ${w[i + 1]} ${w[i + 2]}`;
      if (p.length < 11 || out.phrases.has(p)) continue;
      if (out.phrases.size >= MAX_PHRASES) {
        out.overflow = true;
        break;
      }
      out.phrases.add(p);
    }
    if (out.overflow) break;
    for (const m of t.matchAll(NUMBER_PLAIN)) addNumber(m[0].replace(/\D/g, ""));
    for (const m of t.matchAll(NUMBER_FORMATTED)) {
      const digits = m[0].replace(/\D/g, "");
      if (digits.length < 7) continue;
      addNumber(digits);
      if (digits.length >= 11) addNumber(digits.slice(-10)); // national form of an international number
    }
    for (const m of raw.matchAll(EMAIL)) {
      addSquashed(m[0], 6);
      addSquashed(m[0].slice(0, m[0].indexOf("@")), 7);
    }
    for (const m of raw.matchAll(LABELLED_SECRET)) {
      const value = m[1];
      if (PASSWORD_LABEL.test(m[0]) || /[\d\W_]/.test(value)) addSquashed(value, 5);
    }
    for (const m of raw.matchAll(TOKEN)) if (credentialLike(m[0])) addSquashed(m[0], 8);
  }
  for (const p of out.phrases) {
    const q = p.replace(/ /g, "");
    if (q.length <= MAX_NEEDLE_CHARS) {
      if (out.squashed.size >= MAX_NEEDLES + MAX_PHRASES) out.overflow = true;
      else out.squashed.add(q);
    }
  }
  return out;
}

/**
 * Multi-pattern matcher over the squashed needles. Needles are grouped by length and found with a double rolling hash
 * (32 + 21 bits) behind a bloom filter, so the cost of scanning a destination is (characters x distinct needle lengths)
 * cheap steps no matter how many needles share a prefix. A hash hit is confirmed by string comparison; every step and
 * every comparison is charged to `budget.work`, and running out of work counts as a match (fail closed).
 */
const HASH_BASE_1 = 0x01000193;
const HASH_BASE_2 = 0x5bd1e995;
const BLOOM_BITS = 22;
const MAX_MATCH_WORK = 24_000_000;

interface Budget {
  left: number; // destination characters still allowed to be inspected
  work: number; // matcher steps still allowed
  seen: Map<string, boolean>; // destinations already judged in this call (the verification passes re-meet them)
}

class NeedleIndex {
  private readonly buckets = new Map<number, Map<number, string[]>>();
  private readonly bloom = new Uint8Array(1 << (BLOOM_BITS - 3));
  private readonly powers = new Map<number, [number, number]>();
  readonly lengths: number[] = [];

  constructor(needles: Iterable<string>) {
    for (const n of needles) {
      let h1 = 0;
      let h2 = 0;
      for (let i = 0; i < n.length; i++) {
        const c = n.charCodeAt(i);
        h1 = (Math.imul(h1, HASH_BASE_1) + c) | 0;
        h2 = (Math.imul(h2, HASH_BASE_2) + c) | 0;
      }
      let byHash = this.buckets.get(n.length);
      if (!byHash) {
        byHash = new Map();
        this.buckets.set(n.length, byHash);
        this.lengths.push(n.length);
        let p1 = 1;
        let p2 = 1;
        for (let i = 0; i < n.length; i++) {
          p1 = Math.imul(p1, HASH_BASE_1);
          p2 = Math.imul(p2, HASH_BASE_2);
        }
        this.powers.set(n.length, [p1, p2]);
      }
      const key = keyOf(h1, h2);
      const bucket = byHash.get(key);
      if (bucket) bucket.push(n);
      else byHash.set(key, [n]);
      const bit = bloomBit(h1, n.length);
      this.bloom[bit >>> 3] |= 1 << (bit & 7);
    }
  }

  /** True when `text` contains a needle, or when the work budget ran out before it could be ruled out. */
  matches(text: string, budget: Budget): boolean {
    for (const length of this.lengths) {
      if (length > text.length) continue;
      budget.work -= text.length;
      if (budget.work < 0) return true;
      const byHash = this.buckets.get(length)!;
      const [p1, p2] = this.powers.get(length)!;
      let h1 = 0;
      let h2 = 0;
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 = (Math.imul(h1, HASH_BASE_1) + c) | 0;
        h2 = (Math.imul(h2, HASH_BASE_2) + c) | 0;
        if (i >= length) {
          const old = text.charCodeAt(i - length);
          h1 = (h1 - Math.imul(old, p1)) | 0;
          h2 = (h2 - Math.imul(old, p2)) | 0;
        }
        if (i + 1 < length) continue;
        const bit = bloomBit(h1, length);
        if (!(this.bloom[bit >>> 3] & (1 << (bit & 7)))) continue;
        const bucket = byHash.get(keyOf(h1, h2));
        if (!bucket) continue;
        const start = i + 1 - length;
        for (const n of bucket) {
          budget.work -= length;
          if (budget.work < 0) return true;
          if (text.startsWith(n, start)) return true;
        }
      }
    }
    return false;
  }
}
const keyOf = (h1: number, h2: number) => (h1 >>> 0) * 2_097_152 + (h2 >>> 11);
const bloomBit = (h1: number, length: number) => (Math.imul(h1 ^ Math.imul(length, 0x9e3779b1), 0x85ebca6b) >>> (32 - BLOOM_BITS));

const indexCache = new WeakMap<Set<string>, NeedleIndex>();
function indexOf(set: Set<string>): NeedleIndex {
  let idx = indexCache.get(set);
  if (!idx) {
    idx = new NeedleIndex(set);
    indexCache.set(set, idx);
  }
  return idx;
}

function matchesPrivateData(value: string, needles: PrivateNeedles, budget: Budget): boolean {
  const folded = fold(value);
  if (indexOf(needles.squashed).matches(squash(folded), budget)) return true;
  const digits = folded.replace(/\D/g, "");
  return digits.length >= 5 && indexOf(needles.numbers).matches(digits, budget);
}

function decodeUrlPass(value: string): string {
  // Decode valid byte runs independently: an unrelated %ZZ or invalid UTF-8 byte
  // must not hide a valid encoded phrase. Buffer replaces invalid UTF-8 safely.
  return value.replace(/\+/g, " ").replace(/(?:%[0-9a-f]{2})+/gi, (run) =>
    Buffer.from(run.replace(/%/g, ""), "hex").toString("utf8"));
}

function urlCarriesPrivateData(url: string, needles: PrivateNeedles, budget: Budget): boolean {
  const known = budget.seen.get(url);
  if (known !== undefined) return known;
  const verdict = inspectUrl(url, needles, budget);
  budget.seen.set(url, verdict);
  return verdict;
}

function inspectUrl(url: string, needles: PrivateNeedles, budget: Budget): boolean {
  if (url.length > MAX_URL_CHARS) return true;
  // Inspect the complete destination, including hostname and userinfo. Also check URL serialization and the
  // hostname with punycode labels decoded, but never discard the original Unicode/escaped spelling.
  const forms = [url];
  try {
    const parsed = new URL(url);
    if (parsed.href !== url) forms.push(parsed.href);
    const host = parsed.hostname;
    const unicodeHost = host ? domainToUnicode(host) : "";
    if (unicodeHost && unicodeHost !== host) forms.push(parsed.href.replace(host, unicodeHost));
  } catch {
    // Malformed URLs still receive the same private-data check.
  }
  for (const form of forms) {
    if (form.length > MAX_URL_CHARS) return true;
    let value = form;
    for (let pass = 0; pass < MAX_DECODE_PASSES; pass++) {
      budget.left -= value.length;
      if (budget.left < 0) return true; // too much to inspect: fail closed
      if (matchesPrivateData(value, needles, budget)) return true;
      const next = decodeUrlPass(value);
      if (next === value) break;
      value = next;
    }
    if (matchesPrivateData(value, needles, budget) || decodeUrlPass(value) !== value) return true;
  }
  return false;
}

// Only the fields needed for source-offset edits; no Markdown serialization.
interface MarkdownNode {
  type: string;
  url?: string;
  identifier?: string;
  value?: string;
  alt?: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

function labelText(node: MarkdownNode): string {
  return node.value ?? node.alt ?? (node.children ?? []).map(labelText).join("");
}

// GFM can auto-link even backslash-escaped URL text (and email literals, including mailto:/xmpp: forms) after
// Markdown decoding. Do not reintroduce such a link when an unsafe destination loses its wrapper.
const plainLabel = (label: string) => /https?:|www\.|mailto:|xmpp:|@/i.test(label)
  ? "[link removed]"
  : label.replace(/[!-/:-@\[-`{-~]/g, "\\$&");

const LINK_SCHEME = /^(?:https?|mailto):/i;
const LINK_NODE_TYPES = new Set(["link", "image", "linkReference", "imageReference", "definition"]);

/**
 * Fail-closed output: no destination survives and nothing in the result is parsed as Markdown. Link/email-looking
 * tokens are replaced, then the text is placed in a code fence (longer than any backtick run inside), which the
 * renderer shows verbatim and parses in linear time. Used when a cap is exceeded or the parser throws.
 */
function failClosed(input: unknown): string {
  const text = typeof input === "string" ? input : String(input ?? "");
  const scrubbed = text.replace(/\S+/g, (tok) => (/:\/\/|www\.|@|mailto:|xmpp:/i.test(tok) ? "[link removed]" : tok));
  let longest = 0;
  for (const run of scrubbed.match(/`+/g) ?? []) if (run.length > longest) longest = run.length;
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `[Links in this answer were removed because it could not be checked safely.]\n\n${fence}\n${scrubbed}\n${fence}`;
}

/** Length of the bullet (- * +) or ordered (1. 1)) list marker starting at i, or 0 when there is none. */
function listMarkerLength(text: string, i: number): number {
  let c = text.charCodeAt(i);
  let length = 1;
  if (c === 45 || c === 42 || c === 43) c = text.charCodeAt(i + 1);
  else {
    let j = i;
    while (j < i + 10 && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57) j++;
    if (j === i || j >= i + 10) return 0;
    c = text.charCodeAt(j);
    if (c !== 46 && c !== 41) return 0;
    length = j + 1 - i;
    c = text.charCodeAt(j + 1);
  }
  return Number.isNaN(c) || c === 32 || c === 9 || c === 10 || c === 13 ? length : 0;
}

/**
 * Cheap, single-pass pre-checks that keep degenerate input away from the (superlinear or recursive) Markdown parser.
 * The caps bound the parser's work: the quadratic cases measured on 59 KB inputs (long link text, labels, nested
 * lists) all need either a long bracket span or tens of thousands of lines.
 */
function assertParseable(text: string): void {
  if (text.length > MAX_TEXT_CHARS) throw new LimitError("answer too long");
  let delimiters = 0;
  let brackets = 0;
  let lines = 1;
  let literalStarts = 0;
  let backticks = 0;
  let pipes = 0;
  let entities = 0;
  let backslashes = 0;
  let angles = 0;
  let declarations = 0;
  let indent = 0; // columns of leading whitespace on the current line
  let leading = true; // still inside the current line's leading whitespace, quote markers and list markers
  let containers = 0; // quote / list markers seen at the start of the current line
  let containersTotal = 0;
  let closers = 0;
  let runSpecials = 0; // "." "+" "-" "!" in the current unbroken run of address characters [A-Za-z0-9.+!-]
  const open: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 46 || c === 45 || c === 43 || c === 33) {
      if (++runSpecials > MAX_RUN_SPECIALS) throw new LimitError("too many . + - ! in one unbroken run");
    } else if (!((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57))) runSpecials = 0;
    if (leading) {
      if (c === 32) {
        indent++;
        continue;
      }
      if (c === 9) {
        indent += 4 - (indent % 4);
        continue;
      }
      // Block quote and list markers chained at the start of a line open nested containers; count and bound them.
      if ((c === 45 || c === 42) && containers === 0 && indent <= 3) {
        SPACED_RULE.lastIndex = i;
        const rule = SPACED_RULE.exec(text);
        if (rule) {
          i += rule[0].length - 1;
          leading = false;
          continue;
        }
      }
      const marker = c === 62 ? 1 : listMarkerLength(text, i);
      if (marker) {
        if (c !== 62 && indent > MAX_LIST_INDENT) throw new LimitError("list nested too deep");
        if (++containers > MAX_CONTAINERS_PER_LINE || ++containersTotal > MAX_CONTAINERS_TOTAL) throw new LimitError("containers nested too deep");
        indent += marker;
        i += marker - 1;
        continue;
      }
      leading = false;
    }
    if (c === 64 || (c === 119 && text.startsWith("www.", i)) || (c === 104 && text.startsWith("http", i)) || (c === 58 && text.charCodeAt(i + 1) === 47 && text.charCodeAt(i + 2) === 47)) {
      if (++literalStarts > MAX_LITERAL_STARTS) throw new LimitError("too many link-like literals");
    } else if (c === 96 && ++backticks > MAX_BACKTICKS) throw new LimitError("too many backticks");
    else if (c === 38 && ++entities > MAX_ENTITIES) throw new LimitError("too many character references");
    else if (c === 124 && ++pipes > MAX_PIPES) throw new LimitError("too many pipes");
    if (c === 60) {
      if (++angles > MAX_ANGLE_BRACKETS) throw new LimitError("too many <");
      const n = text.charCodeAt(i + 1);
      if ((n === 33 || n === 63) && ++declarations > MAX_ANGLE_DECLARATIONS) throw new LimitError("too many <! or <?");
    }
    if (c === 42 || c === 95 || c === 126) delimiters++;
    else if (c === 91) {
      if (++brackets > MAX_OPEN_BRACKETS) throw new LimitError("too many brackets");
      open.push(i);
    } else if (c === 93) {
      if (++closers > MAX_CLOSE_BRACKETS) throw new LimitError("too many brackets");
      const start = open.pop();
      if (start !== undefined && i - start > MAX_BRACKET_SPAN) throw new LimitError("bracket span too long");
    } else if (c === 92) {
      // A backslash escapes a following bracket or backslash: skip it so an escaped "]" cannot shorten a measured span.
      // Never skip a line break (a trailing backslash is a hard break) so line counting stays exact.
      if (++backslashes > MAX_BACKSLASHES) throw new LimitError("too many escapes");
      const n = text.charCodeAt(i + 1);
      if (n === 91 || n === 93 || n === 92) i++;
    } else if (c === 10 || c === 13) {
      leading = true;
      indent = 0;
      containers = 0;
      if (c === 10 || text.charCodeAt(i + 1) !== 10) if (++lines > MAX_LINES) throw new LimitError("too many lines");
    }
  }
  if (delimiters > MAX_EMPHASIS_DELIMITERS) throw new LimitError("too many delimiters");
  // A "[" that never closes still makes the parser rescan everything after it, so its reach is bounded as well.
  for (const start of open) if (text.length - start > MAX_BRACKET_SPAN) throw new LimitError("unclosed bracket span too long");
}

interface Analysis {
  removed: CitationCheck["removedLinks"];
  edits: Array<{ start: number; end: number; replacement: string }>;
}

interface Context {
  privateTexts: string[];
  budget: Budget;
  needles?: PrivateNeedles;
}

/** The needle set is built only when a destination actually has to be compared against it. */
function needlesOf(ctx: Context): PrivateNeedles {
  if (!ctx.needles) {
    const needles = privateNeedles(ctx.privateTexts);
    // With a destination to judge, an incomplete needle set cannot be trusted.
    if (needles.overflow) throw new LimitError("private context too large to check");
    ctx.needles = needles;
  }
  return ctx.needles;
}

/**
 * Parses `text` the way the renderer does and reports every destination that must not survive (remote image, or
 * http(s)/mailto destination carrying private data), together with the source edits that would neutralise them.
 */
function analyze(text: string, ctx: Context): Analysis {
  const nodes: MarkdownNode[] = [];
  const root = markdown.parse(text) as MarkdownNode;
  const sourceSpans = new Map<MarkdownNode, MarkdownNode>();
  const stack = [{ node: root, sourceSpan: root }];
  let linkNodes = 0;
  while (stack.length) {
    const entry = stack.pop()!;
    const { node } = entry;
    const sourceSpan = node.position?.start.offset !== undefined && node.position.end.offset !== undefined ? node : entry.sourceSpan;
    nodes.push(node);
    if (LINK_NODE_TYPES.has(node.type) && ++linkNodes > MAX_LINK_NODES) throw new LimitError("too many links");
    sourceSpans.set(node, sourceSpan);
    if (node.children) for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i], sourceSpan });
  }
  const removed: CitationCheck["removedLinks"] = [];
  const edits: Analysis["edits"] = [];
  if (linkNodes === 0) return { removed, edits };
  const definitions = new Map<string, string>();
  for (const node of nodes) {
    // CommonMark resolves a repeated identifier to its first definition.
    if (node.type === "definition" && node.identifier && node.url && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
  }
  for (const node of nodes) {
    const sourceSpan = sourceSpans.get(node)!;
    const start = sourceSpan.position?.start.offset;
    const end = sourceSpan.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const reference = node.type === "linkReference" || node.type === "imageReference";
    const url = reference ? definitions.get(node.identifier ?? "") : node.url;
    if (!url || !LINK_SCHEME.test(url)) continue;
    const mailto = /^mailto:/i.test(url);
    const image = !mailto && (node.type === "image" || node.type === "imageReference");
    if (image) needlesOf(ctx); // remote images are always removed, but an unusable private context still fails closed
    if (!image && !urlCarriesPrivateData(url, needlesOf(ctx), ctx.budget)) continue;
    const reason = image ? "remote_image" : "private_data_in_url";
    removed.push({ url, reason });
    const label = plainLabel(labelText(node));
    // GFM sometimes synthesizes a link from entity/backslash-decoded text without
    // offsets. Fail closed on its nearest positioned span (usually a paragraph)
    // rather than guessing source offsets or silently skipping the rendered link.
    const replacement = sourceSpan !== node ? "[link removed]" : node.type === "definition" ? "" : image ? (label ? `[image: ${label}]` : "") : label || "[link removed]";
    edits.push({ start, end, replacement });
  }
  return { removed, edits };
}

function neutralize(text: unknown, opts: { knownUrls?: string[]; privateTexts: string[] }): { text: string; removed: CitationCheck["removedLinks"] } {
  if (typeof text !== "string" || !opts || !Array.isArray(opts.privateTexts)) throw new LimitError("invalid input");
  assertParseable(text);
  const ctx: Context = { privateTexts: opts.privateTexts, budget: { left: MAX_TOTAL_URL_CHARS, work: MAX_MATCH_WORK, seen: new Map() } };
  const first = analyze(text, ctx);
  // Outermost replacements subsume nested image/label or synthesized-link edits.
  const edits = first.edits.sort((a, b) => a.start - b.start || b.end - a.end);
  const disjoint: typeof edits = [];
  for (const edit of edits) if (!disjoint.length || edit.start >= disjoint[disjoint.length - 1].end) disjoint.push(edit);
  // Apply right-to-left so untouched public links and surrounding Markdown retain
  // their exact spelling, whitespace, titles and source offsets.
  let out = text;
  for (let i = disjoint.length - 1; i >= 0; i--) {
    const { start, end, replacement } = disjoint[i];
    out = out.slice(0, start) + replacement + out.slice(end);
  }
  // Fixpoint verification. The edits above were computed on `text`, but (1) the renderer parses
  // linkifyCitations(text) ("[K1]" becomes "[K1](cite:K1)"), which can change how neighbouring Markdown is read, and
  // (2) replacing a link by its label can glue the label to adjacent prose and create a new autolink. So the final
  // output is analysed again, as stored and as rendered; any destination that should have been removed fails closed.
  const rendered = linkifyCitations(out);
  const views = out !== text ? [out] : [];
  if (rendered !== out) views.push(rendered);
  for (const view of views) {
    assertParseable(view);
    if (analyze(view, ctx).removed.length) throw new LimitError("filtered output still carries a leaking destination");
  }
  return { text: out, removed: first.removed };
}

/**
 * Prompt-injection exfiltration defence on the assistant's OUTPUT: remote markdown images are removed (they load
 * automatically), and http(s)/mailto destinations carrying private phrases, emails, numbers or credential-like tokens
 * are neutralised to inert labels. Matching folds Unicode (NFKC, no marks, no invisible characters), ignores
 * separators, and checks percent/entity-decoded, URL-serialised and punycode-decoded forms.
 *
 * The filter analyses what the renderer parses: after removing links it re-analyses its own output, both as stored and
 * as `linkifyCitations(output)` (what Markdown.tsx renders), and fails closed if a leaking destination is still there.
 * Parser-work caps are applied even to answers without any link: the browser parses the unfiltered text, so a cap that
 * protects render time must not depend on whether the answer happens to contain a link. Caps are set from measured
 * timings, so shapes that are linear for the parser (long dash rules, table borders, code, LaTeX) are not limited.
 *
 * This NEVER throws. Input over the size/delimiter/nesting/link caps, a private-context set too large to scan, or any
 * parser exception makes it fail closed: all links are removed and the whole text is shown as inert code.
 *
 * Known limits (this is a bounded heuristic, not data-loss prevention): it does not catch base64/hex/rot13 or other
 * re-encodings, homoglyphs from other scripts, reordered or partial phrases, a secret split across several URL
 * parameters, short common values, or private data that is paraphrased rather than copied. Digit matching runs over
 * all digits in a destination, so a digit-heavy private value (an amount like "10,000", a date) can block a benign
 * link whose digits happen to contain it. `knownUrls` is deliberately ignored: a cited source whose address echoes
 * three words of the question, or digits from private text, is also neutralised (accepted conservative behaviour).
 * Streamed deltas shown before the final answer are not filtered here.
 */
export function neutralizeLinks(text: string, opts: { knownUrls?: string[]; privateTexts: string[] }): { text: string; removed: CitationCheck["removedLinks"] } {
  try {
    return neutralize(text, opts);
  } catch {
    try {
      return { text: failClosed(text), removed: [{ url: "", reason: "unscannable_output" }] };
    } catch {
      return { text: "[This answer was withheld because its links could not be checked safely.]", removed: [{ url: "", reason: "unscannable_output" }] };
    }
  }
}

/** Everything private the model saw (used to detect it echoed into a URL). */
export function privateTextsOf(items: EvidenceItem[], userText: string): string[] {
  return [userText, ...items.filter((i) => ["PERSONAL_CONTEXT", "MEMORY", "CONVERSATION", "USER_DOCUMENT"].includes(i.type)).map((i) => i.content)];
}
