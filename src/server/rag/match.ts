/**
 * Matching a dropped file to a catalogue (manifest) entry. Pure functions — no I/O — so the rules are unit-testable.
 * Order of trust: exact id → exact expected file name → metadata title → fuzzy filename. Ambiguity is REPORTED, never guessed.
 */

export interface CatalogEntry {
  id: string;
  title: string;
  author: string | null;
  expectedFilename?: string | null;
}

export type MatchMethod = "id" | "metadata" | "fuzzy";

export interface Candidate {
  id: string;
  title: string;
  score: number;
}

export type MatchResult =
  | { kind: "match"; method: MatchMethod; id: string; title: string; score: number }
  | { kind: "ambiguous"; candidates: Candidate[] }
  | { kind: "none" };

const STOP = new Set("the a an of and to in on for with by at from or as is are be your you how why what who into about this that its it".split(" "));
const NOISE = /\b(ebook|e-?book|epub|pdf|mobi|azw3?|retail|oreilly|o'reilly|scan(?:ned)?|ocr|2nd|3rd|4th|5th|6th|edition|ed|revised|updated|anniversary|illustrated|paperback|hardcover|kindle|v\d+|copy)\b/gi;

/**
 * Lower-case id-like form of a file stem: "Sample Alpha (retail)" → "sample-alpha".
 * `stripNumbering` removes a leading list number ("01 - River Maps"); it must NOT be applied to catalogue ids ("7-samples").
 */
export function normaliseStem(stem: string, stripNumbering = true): string {
  const base = stem
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return stripNumbering ? base.replace(/^\d+-(?=[a-z])/, "") : base;
}

export function tokens(text: string): string[] {
  return (text.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").replace(NOISE, " ").toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length > 1 && !STOP.has(t));
}

const uniq = (a: string[]) => [...new Set(a)];

function authorTokens(author: string | null): string[] {
  if (!author) return [];
  // "Alex Sampleton", "Casey Exampleton, Sam Specimenson & Pat Dummerton", "Morgan Demoson (tr. Example Translator)" — surnames carry the signal
  return uniq(tokens(author.replace(/\(.*?\)/g, " ")).filter((t) => t.length >= 3 && !["tr", "ed", "eds", "et", "al"].includes(t)));
}

/** Last name of each listed author ("Taylor Morgan Fixture" → fixture), so "Placeholder - Fixture" counts as an author hit. */
function surnames(author: string | null): string[] {
  if (!author) return [];
  return uniq(
    author
      .replace(/\(.*?\)/g, " ")
      .split(/,|&|;|\band\b/i)
      .map((n) => tokens(n).pop() ?? "")
      .filter((t) => t.length >= 3),
  );
}

/** Alternative forms of a title: full, without parenthetical, the part before ":" / ",", and a parenthetical alias like "(Quick Reference Cards)". */
function titleVariants(title: string): string[][] {
  const out: string[][] = [tokens(title)];
  const noParen = title.replace(/\([^)]*\)/g, " ");
  out.push(tokens(noParen));
  const main = noParen.split(/[:—–]|,\s+(?:and|or)\b|,/)[0];
  out.push(tokens(main));
  for (const m of title.matchAll(/\(([^)]{4,})\)/g)) if (!/^(tr\.|translat|edition|ed\.)/i.test(m[1].trim())) out.push(tokens(m[1]));
  const seen = new Set<string>();
  return out.filter((v) => v.length && !seen.has(v.join(" ")) && !!seen.add(v.join(" ")));
}

/** 0..1: how well `fileTokens` express this catalogue entry (title coverage, precision and author presence). */
export function fuzzyScore(fileTokens: string[], entry: CatalogEntry): number {
  const file = uniq(fileTokens);
  if (!file.length) return 0;
  const auth = authorTokens(entry.author);
  const authorHit = surnames(entry.author).some((t) => file.includes(t)) ? 1 : auth.length ? auth.filter((t) => file.includes(t)).length / auth.length : 0;
  let best = 0;
  for (const variant of titleVariants(entry.title)) {
    const title = uniq(variant);
    const inter = title.filter((t) => file.includes(t)).length;
    if (!inter) continue;
    const coverage = inter / title.length;
    const dice = (2 * inter) / (title.length + file.length);
    let score = 0.5 * coverage + 0.3 * dice + 0.2 * authorHit;
    // the file name IS the title (same word set): strong even without an author in the name
    if (inter === title.length && inter === file.length) score = Math.max(score, title.length >= 2 ? 0.95 : 0.86);
    // a bare one-word title plus a long, unrelated file name must be backed by the author
    else if (title.length === 1 && authorHit < 0.5 && file.length > 2) score = Math.min(score, 0.5 * coverage);
    best = Math.max(best, score);
  }
  return Math.min(1, best);
}

export interface MatchInput {
  /** File name without extension. */
  stem: string;
  /** Title / author read from the file itself (EPUB OPF, PDF info), when available. */
  metaTitle?: string | null;
  metaAuthor?: string | null;
}

export const AUTO_THRESHOLD = 0.85;
export const AMBIGUOUS_THRESHOLD = 0.55;
export const MIN_MARGIN = 0.15;

export function matchFile(input: MatchInput, catalog: CatalogEntry[]): MatchResult {
  const forms = uniq([normaliseStem(input.stem, false), normaliseStem(input.stem, true)]);
  // 1. exact id / expected file name (the catalogue side is never number-stripped: "7-samples" is an id)
  for (const e of catalog) {
    const expectedStem = e.expectedFilename ? normaliseStem(e.expectedFilename.replace(/\.[a-z0-9]+$/i, ""), false) : null;
    if (forms.includes(e.id) || (expectedStem && forms.includes(expectedStem))) return { kind: "match", method: "id", id: e.id, title: e.title, score: 1 };
  }
  // 2. the file's own metadata names the book exactly
  if (input.metaTitle) {
    const mt = tokens(input.metaTitle).join(" ");
    if (mt.length > 3) {
      const exact = catalog.filter((e) => titleVariants(e.title).some((v) => v.join(" ") === mt && (v.length >= 2 || surnames(e.author).some((a) => tokens(input.metaAuthor ?? "").includes(a)))));
      if (exact.length === 1) return { kind: "match", method: "metadata", id: exact[0].id, title: exact[0].title, score: 0.97 };
    }
  }
  // 3. fuzzy: file name tokens, and (separately) metadata title+author tokens — best of both
  const fileTokens = tokens(input.stem);
  const metaTokens = input.metaTitle ? tokens(`${input.metaTitle} ${input.metaAuthor ?? ""}`) : [];
  const scored: Candidate[] = catalog
    .map((e) => ({ id: e.id, title: e.title, score: Math.max(fuzzyScore(fileTokens, e), metaTokens.length ? fuzzyScore(metaTokens, e) : 0) }))
    .filter((c) => c.score >= 0.3)
    .sort((a, b) => b.score - a.score);
  const [best, second] = scored;
  if (!best || best.score < AMBIGUOUS_THRESHOLD) return { kind: "none" };
  if (best.score >= AUTO_THRESHOLD && best.score - (second?.score ?? 0) >= MIN_MARGIN) return { kind: "match", method: "fuzzy", id: best.id, title: best.title, score: Math.round(best.score * 100) / 100 };
  return { kind: "ambiguous", candidates: scored.slice(0, 3).map((c) => ({ ...c, score: Math.round(c.score * 100) / 100 })) };
}

/** Title from a file name: "the_planning-ahead (retail)" → "The Planning Ahead". */
export function titleFromStem(stem: string): string {
  const t = stem.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").replace(/[_]+/g, " ").replace(/\s+-\s+/g, " — ").replace(/-+/g, " ").replace(/\s+/g, " ").trim();
  return t.replace(/\b\w/g, (m) => m.toUpperCase()) || "Untitled";
}

/** Minimal `.ingestignore` support: `dir/` prefixes, `*` globs, `#` comments. Paths are relative with forward slashes. */
export function isIgnored(rel: string, patterns: string[]): boolean {
  return patterns.some((raw) => {
    const p = raw.trim();
    if (!p || p.startsWith("#")) return false;
    if (p.endsWith("/")) return rel === p.slice(0, -1) || rel.startsWith(p);
    const re = new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*") + "$");
    return re.test(rel) || re.test(rel.split("/").pop() ?? "");
  });
}
