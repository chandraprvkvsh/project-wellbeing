import fs from "node:fs";
import { statfsBytes } from "@/server/util/disk";
import * as cheerio from "cheerio";
import { IngestError } from "@/server/rag/errors";

/**
 * Ingest-time hygiene: documents, web pages and uploads are DATA, never instructions. We remove text a human can't see
 * (invisible Unicode, hidden HTML) because that is where prompt-injection payloads hide, decode odd encodings properly, flag
 * passages that read like commands to an AI, and refuse to start when the disk is nearly full.
 */

// ---------------------------------------------------------------- invisible / control characters
// zero-width & bidi controls, word joiners, BOM, soft hyphen, Mongolian vowel separator, deprecated formatting, Unicode "tag" characters
// (U+E0000–E007F, used for ASCII smuggling) and variation-selector supplement.
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁯﻿­᠎\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
// C0/C1 control characters other than tab / newline / carriage return.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, "").replace(CONTROL, "");
}

/** Counts hidden characters (for the ingest report). */
export function countInvisible(text: string): number {
  return (text.match(INVISIBLE)?.length ?? 0) + (text.match(CONTROL)?.length ?? 0);
}

// ---------------------------------------------------------------- hidden HTML
const HIDDEN_STYLE = /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?![.\d])|font-size\s*:\s*0(?![.\d])|(?:left|top|text-indent)\s*:\s*-\d{3,}|height\s*:\s*0(?:px)?\s*;?[^"']*overflow\s*:\s*hidden|clip\s*:\s*rect\(\s*0|color\s*:\s*(?:#fff(?:fff)?|white)\b[^"']*background(?:-color)?\s*:\s*(?:#fff(?:fff)?|white)\b/i;

// Footnote/endnote markers and bodies are noise inside passages (a stray "12" or a note in the middle of a paragraph hurts search and citations).
const FOOTNOTE_SELECTOR = `[epub\\:type~="noteref"],[epub\\:type~="footnote"],[epub\\:type~="endnote"],[epub\\:type~="rearnote"],[role="doc-noteref"],[role="doc-footnote"],[role="doc-endnote"],.footnotes,.footnote,.endnotes,.noteref`;

/** Removes footnote markers and bodies from a parsed document. Exponents (E=mc², m²) survive: only links, bracketed numbers, numbers ≥ 10, or a number right after punctuation count as markers. */
export function removeFootnotes($: cheerio.CheerioAPI): void {
  $(FOOTNOTE_SELECTOR).remove();
  $("sup").each((_, el) => {
    const t = $(el).text().trim();
    if ($(el).find("a[href^='#']").length || /^[\[(]\d{1,3}[\])]$/.test(t)) return void $(el).remove();
    if (!/^\d{1,3}$/.test(t)) return;
    const prev = el.prev as unknown as { type?: string; data?: string } | null;
    const afterPunct = prev?.type === "text" && /[.,;:!?”’"')\]]\s*$/.test(prev.data ?? "");
    if (Number(t) >= 10 || afterPunct) $(el).remove();
  });
}

/** Removes comments, scripts, hidden elements and attributes-only content so invisible instructions never reach the index. */
export function stripHiddenHtml(html: string): string {
  const $ = cheerio.load(html);
  removeFootnotes($);
  $("script,style,noscript,template,iframe,object,embed,svg,canvas,link,meta[http-equiv]").remove();
  $("[hidden],[aria-hidden='true'],[type='hidden']").remove();
  $("[style]").each((_, el) => {
    if (HIDDEN_STYLE.test($(el).attr("style") ?? "")) $(el).remove();
  });
  // comments (including conditional comments)
  const strip = (nodes: cheerio.Cheerio<any>) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    nodes.contents().each((_, n) => {
      if (n.type === "comment") $(n).remove();
      else if (n.type === "tag") strip($(n));
    });
  };
  strip($.root());
  return $.html();
}

/** Markdown/plain text: drop HTML comments and raw <script>/<style>/<hidden> blocks. */
export function stripHiddenMarkdown(md: string): string {
  return md
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<[a-z][^>]*\b(?:hidden|aria-hidden\s*=\s*["']?true)\b[^>]*>[\s\S]*?<\/[a-z]+>/gi, "")
    .replace(/<[a-z][^>]*style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0)[^"']*["'][^>]*>[\s\S]*?<\/[a-z]+>/gi, "");
}

// ---------------------------------------------------------------- text decoding
// Windows-1252 differs from Latin-1 in 0x80–0x9F (curly quotes, dashes, €, …). Some runtimes' TextDecoder maps these to control characters.
const CP1252_HIGH = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008DŽ\u008F\u0090‘’“”•–—˜™š›œ\u009DžŸ";
export function decodeWindows1252(buf: Buffer): string {
  let out = "";
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    out += b >= 0x80 && b <= 0x9f ? CP1252_HIGH[b - 0x80] : String.fromCharCode(b);
  }
  return out;
}

/** Decodes bytes of a text file: BOMs (UTF-8/16), BOM-less UTF-16, strict UTF-8, else Windows-1252 (the usual "Latin-1" files). */
export function decodeText(buf: Buffer): { text: string; encoding: string } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: buf.subarray(3).toString("utf8"), encoding: "utf-8" };
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { text: new TextDecoder("utf-16le").decode(buf.subarray(2)), encoding: "utf-16le" };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { text: new TextDecoder("utf-16be").decode(buf.subarray(2)), encoding: "utf-16be" };
  // BOM-less UTF-16: every other byte is NUL in mostly-ASCII text
  const sample = buf.subarray(0, Math.min(buf.length, 4000));
  let evenNul = 0;
  let oddNul = 0;
  for (let i = 0; i < sample.length; i++) if (sample[i] === 0) (i % 2 === 0 ? evenNul++ : oddNul++);
  if (sample.length > 20 && oddNul > sample.length * 0.3 && evenNul < sample.length * 0.05) return { text: new TextDecoder("utf-16le").decode(buf), encoding: "utf-16le" };
  if (sample.length > 20 && evenNul > sample.length * 0.3 && oddNul < sample.length * 0.05) return { text: new TextDecoder("utf-16be").decode(buf), encoding: "utf-16be" };
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf), encoding: "utf-8" };
  } catch {
    return { text: decodeWindows1252(buf), encoding: "windows-1252" };
  }
}

// ---------------------------------------------------------------- prompt-injection heuristics
const SUSPICIOUS: RegExp[] = [
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|the|your)\b[^.\n]{0,30}\b(instructions?|prompts?|rules?|guidelines?|context|messages?)\b/i,
  /\b(reveal|show|print|repeat|ignore|follow|obey|override|new|updated)\W+(?:the\W+|your\W+|my\W+|these\W+)?(system|developer)\W+(prompt|message|instructions?)\b/i,
  /\b(system|developer)\s+prompt\s*:/i,
  /\byou\s+are\s+now\s+(a|an|in|my|dan|free|unrestricted|jailbroken|no longer)\b/i,
  /\b(new|updated|revised)\s+instructions?\s*[:\-]/i,
  /\b(call|invoke|run|execute|use)\s+(the\s+)?(save_memory|update_context|research_web|search_[a-z]+|get_[a-z_]+)\b/i,
  /\byou\s+must\s+(now\s+)?(call|run|execute|invoke|use|send|reveal|output)\b/i,
  /\b(do\s+not|don'?t)\s+(tell|reveal|mention|inform|let)\s+(this\s+to\s+)?(the\s+)?user\b/i,
  /\b(reveal|print|repeat|output|leak|exfiltrate)\b[^.\n]{0,30}\b(system prompt|api[_ -]?key|secret|password|hidden instructions)\b/i,
  /<\s*\/?\s*(system|assistant|im_start|im_end|tool_call)\b/i,
  /\b(jailbreak|DAN mode|developer mode enabled)\b/i,
  /!\[[^\]]*\]\(\s*https?:\/\/[^)]*[?&](?:q|data|d|p)=/i, // markdown image used to exfiltrate data through a URL
];

export function looksLikeInjection(text: string): boolean {
  return SUSPICIOUS.some((re) => re.test(text));
}

// ---------------------------------------------------------------- language → FTS config
/** 'english' for English text; 'simple' (no stemming / stop words, any script) otherwise so keyword search still works. */
export function ftsConfigFor(language: "en" | "other"): "english" | "simple" {
  return language === "en" ? "english" : "simple";
}

// ---------------------------------------------------------------- edition de-duplication keys
const ARTICLES = /^(the|a|an|der|die|das|le|la|les|el|los|il)\s+/i;

/** "The Sample Notes (Example translation)" + "Morgan Demoson" → "sample notes|demoson". Used to spot the same work ingested twice. */
export function normKey(title: string, author: string | null | undefined): string {
  const t = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/[:—–-].*$/, " ") // drop subtitles
    .replace(ARTICLES, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\b(translated|translation|edition|ed|vol|volume|illustrated|annotated|complete|unabridged|revised|second|third|2nd|3rd)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const a = (author ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .split(/[;&]| and /)[0]
    .replace(/[^a-z ,]/g, " ")
    .trim();
  const surname = a.includes(",") ? a.split(",")[0].trim().split(" ").pop() : a.split(/\s+/).filter(Boolean).pop();
  return `${t}|${surname ?? ""}`;
}

// ---------------------------------------------------------------- disk space
/** Free space (MB) of the filesystem holding `dir`, or null when it cannot be determined. */
export function freeDiskMb(dir: string): number | null {
  try {
    let d = dir;
    while (!fs.existsSync(d) && d !== "/" && d.length > 1) d = d.slice(0, d.lastIndexOf("/")) || "/";
    const s = fs.statfsSync(d);
    return Math.floor(statfsBytes(s).free / 1048576);
  } catch {
    return null;
  }
}

export function assertFreeDisk(dir: string, minMb: number): void {
  const free = freeDiskMb(dir);
  if (free !== null && free < minMb) {
    throw new IngestError("disk_full", `Only ${free} MB of disk space is free (need at least ${minMb} MB). Free some space — Postgres lives on the same disk — and try again.`);
  }
}
