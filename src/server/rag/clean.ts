import type { DocSection } from "@/server/rag/types";

const LIGATURES: Record<string, string> = { "ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl", "ﬅ": "st", "ﬆ": "st" };

/** Typographic clean-up shared by every parser: ligatures, soft hyphens, odd spaces, control characters. */
export function normaliseTypography(text: string): string {
  return text
    .replace(/[ﬀ-ﬆ]/g, (c) => LIGATURES[c] ?? c)
    .replace(/­/g, "") // soft hyphen
    .replace(/[​‌‍⁠﻿]/g, "")
    .replace(/[ -   　 ]/g, " ");
}

/** Front/back matter that adds noise (and wrong citations): copyright pages, praise, dedications, "also by", marketing. */
const FRONT_BACK =
  /^(copyright( page| notice)?|title page|half[- ]?title( page)?|dedication|epigraph|acknowledg(e)?ments?|about the authors?|about the author and|also by [\w .,'’-]+|other books by [\w .,'’-]+|books by [\w .,'’-]+|praise for [\w .,'’:-]+|colophon|credits|permissions|reading group guide|discussion questions|sign up for [\w .,'’-]+|discover more [\w .,'’-]+|newsletter|back cover|cover|also available|for more information|index|subject index|name index|list of (illustrations|figures|tables|abbreviations)|table of contents|contents|bibliography|references|works cited|further reading|about the publisher|about project gutenberg|the project gutenberg.*)\.?$/i;

export function isFrontBackMatter(title: string): boolean {
  return FRONT_BACK.test(title.trim().replace(/\s+/g, " "));
}

/** Removes front/back-matter sections. Never removes everything (a tiny doc stays intact). */
export function stripFrontBackMatter(sections: DocSection[]): DocSection[] {
  const kept = sections.filter((s) => !s.path.some((p) => isFrontBackMatter(p)));
  return kept.length >= Math.max(1, Math.floor(sections.length * 0.25)) ? kept : sections;
}

const EN_STOP = new Set("the of and to in a is that it for was on with as be by at this from are or have not but his her they we you he she which an were has had their its more one all would there been who will can than when what about them into some could other time these out our up said do if so no only over such very also after most may even new any because between those through where being both under".split(" "));

/** Cheap language guess (English-vs-other) from stop-word density. */
export function detectLanguage(sample: string): { language: "en" | "other"; stopwordRatio: number } {
  // Non-Latin scripts (Cyrillic, Greek, Arabic, Hebrew, Devanagari, CJK, …) are never English, however few Latin words there are.
  const letters = sample.slice(0, 40_000).match(/\p{L}/gu) ?? [];
  if (letters.length >= 50) {
    const latin = letters.filter((c) => /\p{Script=Latin}/u.test(c)).length;
    if (latin / letters.length < 0.5) return { language: "other", stopwordRatio: 0 };
  }
  const words = (sample.slice(0, 40_000).toLowerCase().match(/[a-zà-ÿ']+/g) ?? []).slice(0, 6000);
  if (words.length < 50) return { language: "en", stopwordRatio: 0 };
  const hits = words.filter((w) => EN_STOP.has(w)).length;
  const ratio = hits / words.length;
  return { language: ratio >= 0.14 ? "en" : "other", stopwordRatio: Math.round(ratio * 1000) / 1000 };
}

/** A multi-page PDF whose pages yield almost no text is a scan (image-only). */
export function looksScanned(pageCount: number, totalChars: number): boolean {
  if (pageCount < 3) return totalChars < 100;
  return totalChars / pageCount < 60;
}

/** Rough sanity bounds for a good book chunking: tells "parsed but looks wrong" apart from a healthy ingest. */
export function chunkingLooksSane(charCount: number, chunkCount: number, avgTokens: number): string | null {
  if (chunkCount === 0) return "no chunks produced";
  if (charCount > 20_000 && chunkCount < 2) return "very few chunks for the amount of text";
  if (avgTokens < 40 && chunkCount > 20) return "chunks are unusually small (text may be fragmented)";
  return null;
}
