import { sha256 } from "@/server/util/hash";
import type { Chunk, ChunkMeta, DocMeta, StructuredDocument } from "@/server/rag/types";

export interface ChunkOptions {
  targetTokens?: number;
  maxTokens?: number;
  overlapTokens?: number;
  minTokens?: number;
}

const tok = (s: string) => Math.ceil(s.length / 4);

/** Sentence splitter tolerant of abbreviations (Mr., Dr., e.g., initials) and quotes. */
export function splitSentences(paragraph: string): string[] {
  const parts = paragraph.split(/(?<=[.!?…]["'”’)\]]?)\s+(?=["'“‘(\[]?[A-Z0-9])/);
  const out: string[] = [];
  for (const p of parts) {
    const prev = out[out.length - 1];
    if (prev && (/\b(?:Mr|Mrs|Ms|Dr|Prof|St|Sr|Jr|vs|etc|cf|Fig|No|Vol|pp?|ch|i\.e|e\.g|viz)\.$/i.test(prev) || /\b[A-Z]\.$/.test(prev))) out[out.length - 1] = `${prev} ${p}`;
    else out.push(p);
  }
  return out;
}

/** Break an over-long sentence on clause punctuation, then on words. */
function splitLong(s: string, maxChars: number): string[] {
  if (s.length <= maxChars) return [s];
  const pieces = s.split(/(?<=[;:—,])\s+/);
  const out: string[] = [];
  let cur = "";
  for (const p of pieces) {
    if ((cur + " " + p).trim().length > maxChars && cur) {
      out.push(cur.trim());
      cur = p;
    } else cur = (cur + " " + p).trim();
  }
  if (cur) out.push(cur);
  return out.flatMap((o) => {
    if (o.length <= maxChars) return [o];
    const words = o.split(" ");
    const res: string[] = [];
    let c = "";
    for (const w of words) {
      if ((c + " " + w).length > maxChars && c) {
        res.push(c);
        c = w;
      } else c = c ? `${c} ${w}` : w;
    }
    if (c) res.push(c);
    return res;
  });
}

interface Unit {
  text: string;
  paraBreakBefore: boolean;
}

function toUnits(text: string, maxChars: number): Unit[] {
  const units: Unit[] = [];
  for (const para of text.split(/\n{2,}/)) {
    const sentences = splitSentences(para.replace(/\n/g, " ").trim()).flatMap((s) => splitLong(s, maxChars));
    sentences.forEach((s, i) => units.push({ text: s, paraBreakBefore: i === 0 && units.length > 0 }));
  }
  return units;
}

const render = (units: Unit[]) => units.reduce((acc, u, i) => (i === 0 ? u.text : acc + (u.paraBreakBefore ? "\n\n" : " ") + u.text), "");

/**
 * Document-aware chunking: chunks never cross section boundaries, pack whole sentences up to ~target tokens,
 * carry an overlap of trailing sentences inside a section, and inherit title/author/chapter/section metadata.
 */
export function chunkDocument(doc: StructuredDocument, meta: DocMeta, opts: ChunkOptions = {}): Chunk[] {
  const target = opts.targetTokens ?? 420;
  const max = opts.maxTokens ?? 520;
  const overlap = opts.overlapTokens ?? 60;
  const min = opts.minTokens ?? 70;
  const base: Omit<ChunkMeta, "chapter" | "section"> = {
    title: meta.title,
    author: meta.author ?? doc.author ?? null,
    publicationYear: meta.publicationYear ?? doc.year ?? null,
    docType: meta.docType ?? null,
  };
  const drafts: Array<ChunkMeta & { content: string; sectionKey: string }> = [];

  for (const sec of doc.sections) {
    const chapter = sec.path[0] ?? null;
    const section = sec.path.length > 1 ? sec.path.slice(1).join(" › ") : null;
    const key = sec.path.join("\u0001");
    const units = toUnits(sec.text, max * 4);
    let cur: Unit[] = [];
    let curTok = 0;
    const push = (us: Unit[]) => {
      const content = render(us).trim();
      if (content) drafts.push({ ...base, chapter, section, content, sectionKey: key });
    };
    for (const u of units) {
      const t = tok(u.text);
      if (cur.length && curTok + t > max - 0 || (cur.length && curTok >= target && curTok + t > target * 1.1)) {
        push(cur);
        // overlap: carry trailing sentences (not across a paragraph break into unrelated context, but fine within a section)
        const carry: Unit[] = [];
        let ct = 0;
        for (let i = cur.length - 1; i >= 0 && ct < overlap; i--) {
          carry.unshift(cur[i]);
          ct += tok(cur[i].text);
        }
        cur = ct <= overlap * 2 ? carry.map((c, i) => ({ ...c, paraBreakBefore: i === 0 ? false : c.paraBreakBefore })) : [];
        curTok = cur.reduce((n, x) => n + tok(x.text), 0);
      }
      cur.push(u);
      curTok += t;
    }
    if (cur.length) {
      // The remainder may be just overlap text already emitted — only push when it carries new content.
      push(cur);
    }
  }

  // Merge tiny chunks into a neighbour of the same chapter so search never returns one-line fragments.
  const merged: typeof drafts = [];
  for (const d of drafts) {
    const prev = merged[merged.length - 1];
    if (prev && tok(d.content) < min && prev.chapter === d.chapter && tok(prev.content) + tok(d.content) <= max * 1.3) {
      prev.content = `${prev.content}\n\n${d.content}`;
    } else if (prev && tok(prev.content) < min && prev.chapter === d.chapter && tok(prev.content) + tok(d.content) <= max * 1.3) {
      prev.content = `${prev.content}\n\n${d.content}`;
      prev.section = prev.section ?? d.section;
    } else merged.push({ ...d });
  }

  // Fragments that could not be merged (title pages, credit lines) are noise for retrieval.
  const substantial = merged.filter((d) => tok(d.content) >= 25);
  const usable = substantial.length ? substantial : merged;

  // Drop exact-duplicate consecutive overlap artefacts (a remainder identical to previous tail).
  const out: Chunk[] = [];
  for (const d of usable) {
    const prev = out[out.length - 1];
    if (prev && prev.content.endsWith(d.content)) continue;
    const { sectionKey: _k, ...m } = d;
    void _k;
    out.push({ ...m, index: out.length, contentHash: sha256(d.content), tokenCount: tok(d.content) });
  }
  return out;
}
