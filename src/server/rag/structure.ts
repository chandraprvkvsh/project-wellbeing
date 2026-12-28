import { normaliseTypography, stripFrontBackMatter } from "@/server/rag/clean";
import type { DocSection, OutlineEntry, StructuredDocument } from "@/server/rag/types";

const ORDINALS = "FIRST|SECOND|THIRD|FOURTH|FIFTH|SIXTH|SEVENTH|EIGHTH|NINTH|TENTH|ELEVENTH|TWELFTH|THIRTEENTH|FOURTEENTH|FIFTEENTH|SIXTEENTH|SEVENTEENTH|EIGHTEENTH|NINETEENTH|TWENTIETH";
const NUMWORD = "ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT|NINE|TEN|ELEVEN|TWELVE";
const ROMAN = "[IVXLCDM]{1,8}";

export interface GutenbergInfo {
  title: string | null;
  author: string | null;
  translator: string | null;
}

/** Strips the Project Gutenberg licence header/footer and reads the catalogue header fields. */
export function stripGutenberg(raw: string): { text: string; info: GutenbergInfo | null } {
  const start = raw.match(/\*\*\* ?START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*\*\*\*/i);
  if (!start || start.index === undefined) return { text: raw, info: null };
  const header = raw.slice(0, start.index);
  const field = (name: string) => header.match(new RegExp(`^${name}:\\s*(.+)$`, "im"))?.[1]?.trim() ?? null;
  let body = raw.slice(start.index + start[0].length);
  const end = body.search(/\*\*\* ?END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK/i);
  if (end >= 0) body = body.slice(0, end);
  // transcriber credits at the very top ("Produced by …", "HTML version by …")
  body = body.replace(/^\s*((?:Produced by|E-text prepared by|Transcribed|HTML version by|Updated editions|Online Distributed|This file was produced)[^\n]*\n(?:[^\n]+\n)*?)\n/i, "\n");
  return { text: body, info: { title: field("Title"), author: field("Author"), translator: field("Translator") } };
}

/** Removes page numbers and running headers/footers that repeat across PDF pages. */
export function stripRunningHeaders(pages: string[]): string[] {
  const norm = (l: string) => l.trim().toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ");
  const counts = new Map<string, number>();
  const edges = (p: string) => {
    const lines = p.split("\n").map((l) => l.trim()).filter(Boolean);
    return new Set([...lines.slice(0, 2), ...lines.slice(-2)].map(norm));
  };
  if (pages.length >= 4) for (const p of pages) for (const e of edges(p)) counts.set(e, (counts.get(e) ?? 0) + 1);
  const repeated = new Set([...counts].filter(([k, n]) => k.length > 0 && n >= Math.max(3, pages.length * 0.4)).map(([k]) => k));
  return pages.map((p) =>
    p
      .split("\n")
      .filter((l) => {
        const t = l.trim();
        if (/^(page\s+)?\d{1,4}$/i.test(t)) return false;
        return !repeated.has(norm(t));
      })
      .join("\n"),
  );
}

interface Block {
  text: string;
  heading?: { level: number; title: string };
}

function isMostlyUpper(s: string): boolean {
  const letters = s.replace(/[^A-Za-z]/g, "");
  return letters.length >= 3 && letters.replace(/[^A-Z]/g, "").length / letters.length >= 0.8;
}

/** Heading heuristics for one standalone line. Returns relative level (1 = top) or null. */
export function detectHeading(line: string): { level: number; title: string } | null {
  const t = line.trim().replace(/\s+/g, " ");
  const md = t.match(/^(#{1,6})\s+(.+)$/);
  if (md) return md[2].length <= 300 ? { level: md[1].length, title: md[2].trim() } : null;
  if (t.length < 2 || t.length > 90) return null;
  if (new RegExp(`^(THE\\s+)?(${ORDINALS})\\s+(BOOK|PART|CANTO)\\b`, "i").test(t)) return { level: 1, title: t };
  if (new RegExp(`^(BOOK|PART|VOLUME|CANTO)\\s+(${ROMAN}|\\d+|${NUMWORD})\\b\\.?`, "i").test(t) && t.split(" ").length <= 10) return { level: 1, title: t };
  // "Chapter IV", "LETTER 12", "Discourse II. On friendship" — the keyword must be followed by a number.
  if (new RegExp(`^(CHAPTER|SECTION|LETTER|LECTURE|DISCOURSE|ESSAY|SAYING|ACT)\\s+(${ROMAN}|\\d+|${NUMWORD})\\b`, "i").test(t) && t.split(" ").length <= 12) return { level: 2, title: t };
  // Standalone structural words only as short lines (not "Introduction to the …" sentences).
  if (/^(PROLOGUE|EPILOGUE|PREFACE|INTRODUCTION|FOREWORD|APPENDIX|CONCLUSION|CONTENTS)\b/i.test(t) && t.split(" ").length <= 4) return { level: 2, title: t };
  if (/^(Ch\.|Chap\.)\s*\d+\.?$/i.test(t)) return { level: 2, title: t };
  if (new RegExp(`^${ROMAN}\\.?$`).test(t) && t.length > 1) return { level: 2, title: t.replace(/\.$/, "") };
  if (/^[IVX]\.?$/.test(t)) return { level: 2, title: t.replace(/\.$/, "") };
  if (isMostlyUpper(t) && t.length <= 70 && !/[.,;:!?]$/.test(t) && t.split(" ").length <= 10) return { level: 2, title: t };
  return null;
}

/** Re-flows hard-wrapped lines into paragraphs; leaves blank-line paragraph breaks intact. */
export function reflow(text: string): string {
  const lines = text.split("\n");
  const nonEmpty = lines.filter((l) => l.trim());
  const blankRatio = 1 - nonEmpty.length / Math.max(lines.length, 1);
  const lens = nonEmpty.map((l) => l.trim().length).sort((a, b) => a - b);
  const median = lens[Math.floor(lens.length / 2)] ?? 60;
  const paras: string[] = [];
  let cur: string[] = [];
  const flush = () => {
    if (cur.length) paras.push(cur.join(" ").replace(/\s+/g, " ").trim());
    cur = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l) {
      flush();
      continue;
    }
    // A standalone short line is kept as its own block so heading detection can see it.
    if (detectHeading(l) && (i === 0 || !lines[i - 1].trim()) && (i === lines.length - 1 || !lines[i + 1].trim() || blankRatio < 0.02)) {
      flush();
      paras.push(l);
      continue;
    }
    const prev = cur[cur.length - 1];
    // PDFs without blank lines: break when a short line ends a sentence and the next one starts a new one.
    if (prev && blankRatio < 0.03 && prev.length < median * 0.6 && /[.!?:"”')]$/.test(prev) && /^[A-Z"“(]/.test(l)) flush();
    if (prev && /[a-z]-$/.test(prev) && /^[a-z]/.test(l)) cur[cur.length - 1] = prev.slice(0, -1) + l;
    else cur.push(l);
  }
  flush();
  return paras.join("\n\n");
}

function normaliseLevels(blocks: Block[]): void {
  const levels = [...new Set(blocks.filter((b) => b.heading).map((b) => b.heading!.level))].sort((a, b) => a - b);
  const map = new Map(levels.map((l, i) => [l, i + 1]));
  for (const b of blocks) if (b.heading) b.heading.level = map.get(b.heading.level)!;
}

export function cleanText(raw: string): string {
  return normaliseTypography(raw)
    .replace(/\r\n?/g, "\n")
    .replace(/ /g, " ")
    .replace(/\f/g, "\n\n")
    .replace(/[\u0000-\u0008\u000b\u000e-\u001f]/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{4,}/g, "\n\n\n");
}

/**
 * Turns parsed text into a structured document: Gutenberg boilerplate removed, paragraphs re-flowed,
 * headings detected (markdown `#` or plain-text conventions), TOC-like runs dropped, sections emitted with heading paths.
 */
export function structureText(input: { text: string; plain: boolean; title?: string | null; author?: string | null; year?: number | null }): StructuredDocument {
  const g = stripGutenberg(cleanText(input.text));
  let text = g.text;
  const hasMdHeadings = /^#{1,6} \S/m.test(text);
  if (input.plain || !hasMdHeadings) text = input.plain ? reflow(text) : text;

  const TOC_LINE = /^(?:(?:BOOK|CHAPTER|PART|LETTER|VOLUME)\s+(?:[IVXLC]+|\d+)\.?,?\s*){3,}/i;
  const blocks: Block[] = [];
  for (const raw of text.split(/\n{2,}/)) {
    const b = raw.trim();
    if (!b) continue;
    if (TOC_LINE.test(b)) continue; // a run of "BOOK I BOOK II …" is a table of contents
    const h = !b.includes("\n") ? detectHeading(b) : null;
    if (h) {
      blocks.push({ text: b, heading: h });
      continue;
    }
    if (input.plain) {
      // Numbered chapters with numbered verses: "4. 1. The station is …" / "Ch. 1. 1. …" / a bare "6."
      const m = b.match(/^(?:Ch\.\s*)?(\d{1,3})\.\s+1\.\s+([\s\S]*)$/);
      if (m) {
        blocks.push({ text: `Chapter ${m[1]}`, heading: { level: 2, title: `Chapter ${m[1]}` } }, { text: `1. ${m[2]}` });
        continue;
      }
      const bare = b.match(/^(\d{1,3})\.$/);
      if (bare) {
        blocks.push({ text: `Chapter ${bare[1]}`, heading: { level: 2, title: `Chapter ${bare[1]}` } });
        continue;
      }
    }
    blocks.push({ text: b });
  }
  // Plain-text roman-numeral headings are often followed by a title line ("I." / "Of Friendship").
  for (let i = 0; i < blocks.length - 1; i++) {
    const h = blocks[i].heading;
    const nxt = blocks[i + 1];
    if (h && /^[IVXLCDM]+\.?$|^\d+\.?$/.test(h.title) && !nxt.heading && nxt.text.length < 70 && !/[.!?]$/.test(nxt.text)) {
      h.title = `${h.title.replace(/\.$/, "")}. ${nxt.text}`;
      blocks.splice(i + 1, 1);
    }
  }
  // A run of ≥4 consecutive same-level headings with no text between them is a table of contents, not structure.
  for (let i = 0; i < blocks.length; ) {
    if (!blocks[i].heading) {
      i++;
      continue;
    }
    let j = i;
    while (j < blocks.length && blocks[j].heading && blocks[j].heading!.level === blocks[i].heading!.level) j++;
    if (j - i >= 4) blocks.splice(i, j - i);
    else i = Math.max(j, i + 1);
  }
  normaliseLevels(blocks);

  const sections: DocSection[] = [];
  const outline: OutlineEntry[] = [];
  const stack: Array<{ level: number; title: string }> = [];
  let buf: string[] = [];
  const emit = () => {
    const body = buf.join("\n\n").trim();
    buf = [];
    if (body) sections.push({ path: stack.map((s) => s.title), text: body });
  };
  for (const b of blocks) {
    if (b.heading) {
      emit();
      while (stack.length && stack[stack.length - 1].level >= b.heading.level) stack.pop();
      stack.push(b.heading);
      outline.push({ level: b.heading.level, title: b.heading.title });
    } else buf.push(b.text.replace(/^>\s?/, "").replace(/^[-*]\s+/gm, "- "));
  }
  emit();

  // copyright pages, praise, dedications, "also by", indexes, bibliographies … (never strips a tiny doc down to nothing)
  const stripped = stripFrontBackMatter(sections);
  sections.length = 0;
  sections.push(...stripped);

  // Drop dense runs of tiny sections (tables of contents, index stubs).
  const tiny = (s: DocSection) => s.text.length < 80;
  const kept = sections.filter((s, i) => !(tiny(s) && (tiny(sections[i - 1] ?? { path: [], text: "x".repeat(100) }) || tiny(sections[i + 1] ?? { path: [], text: "x".repeat(100) })) && sections.length > 6));

  // A single top-level heading is the document title, not a chapter.
  const topLevel = outline.filter((o) => o.level === 1);
  let title = input.title ?? g.info?.title ?? null;
  if (topLevel.length === 1 && outline[0]?.level === 1 && !/^(THE\s+)?(BOOK|PART|CHAPTER|SECTION|VOLUME|LETTER|\w+\s+BOOK)\b/i.test(topLevel[0].title)) {
    title ??= topLevel[0].title;
    for (const s of kept) if (s.path[0] === topLevel[0].title) s.path = s.path.slice(1);
  }
  const final = kept.length ? kept : sections;
  const author = input.author ?? g.info?.author ?? null;
  return { title, author, year: input.year ?? null, sections: final, outline, charCount: final.reduce((n, s) => n + s.text.length, 0) };
}
