/**
 * Lightweight "these may conflict" detector for stored memories / context lines.
 * It only looks for the same kind of quantity ("14 months", "$20k", "5 days") stated with different values about an
 * overlapping topic — a SUGGESTION to review, never an automatic decision.
 */
export interface Statement {
  id: string;
  content: string;
}
export interface Conflict {
  a: Statement;
  b: Statement;
  unit: string;
  valueA: number;
  valueB: number;
  score: number;
  reason: string;
}

const NUM_WORDS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100,
};
const STOP = new Set(["the", "and", "that", "this", "with", "from", "have", "has", "had", "are", "was", "were", "for", "but", "not", "you", "your", "user", "their", "they", "about", "which", "will", "would", "than", "then", "into", "over", "some", "more", "most", "very", "also", "just", "been", "being", "currently", "now", "of", "in", "a", "an", "to", "is", "it", "on", "at", "as", "by", "or", "my", "i", "me"]);
const SKIP_BEFORE_UNIT = new Set(["of", "in", "the", "a", "an", "to", "worth"]);

function parseNumber(tok: string): number | null {
  const t = tok.toLowerCase().replace(/,/g, "");
  if (t in NUM_WORDS) return NUM_WORDS[t];
  const m = t.match(/^(\d+(?:\.\d+)?)(k|m)?$/);
  if (!m) return null;
  return Number(m[1]) * (m[2] === "k" ? 1_000 : m[2] === "m" ? 1_000_000 : 1);
}
function stripPlural(w: string): string {
  return w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w;
}

export function extractQuantities(text: string): Array<{ value: number; unit: string }> {
  const out: Array<{ value: number; unit: string }> = [];
  const toks = text.toLowerCase().replace(/[()"“”]/g, " ").replace(/([.;:!?])(\s|$)/g, " $2").split(/\s+/).filter(Boolean);
  for (let i = 0; i < toks.length; i++) {
    let tok = toks[i];
    let currency = false;
    if (/^[$€£₹]/.test(tok)) {
      currency = true;
      tok = tok.slice(1);
    }
    const percent = tok.endsWith("%");
    if (percent) tok = tok.slice(0, -1);
    const value = parseNumber(tok);
    if (value === null) continue;
    if (currency) {
      out.push({ value, unit: "currency" });
      continue;
    }
    if (percent) {
      out.push({ value, unit: "percent" });
      continue;
    }
    let j = i + 1;
    while (j < toks.length && SKIP_BEFORE_UNIT.has(toks[j])) j++;
    const unit = toks[j]?.replace(/[^a-z]/g, "");
    if (unit && unit.length > 1 && !STOP.has(unit) && parseNumber(unit) === null) out.push({ value, unit: stripPlural(unit) });
  }
  return out;
}

function topicTokens(text: string): Set<string> {
  const set = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z]+/)) {
    if (raw.length < 4 || STOP.has(raw) || raw in NUM_WORDS) continue;
    set.add(stripPlural(raw));
  }
  return set;
}

export function findConflicts(items: Statement[], max = 5): Conflict[] {
  const prepared = items.map((s) => ({ s, q: extractQuantities(s.content), t: topicTokens(s.content) })).filter((x) => x.q.length > 0);
  const found: Conflict[] = [];
  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      const A = prepared[i];
      const B = prepared[j];
      let shared = 0;
      for (const t of A.t) if (B.t.has(t)) shared++;
      const union = A.t.size + B.t.size - shared;
      const jac = union ? shared / union : 0;
      if (shared < 1 || jac < 0.2) continue;
      for (const qa of A.q) {
        const qb = B.q.find((q) => q.unit === qa.unit && q.value !== qa.value);
        if (!qb) continue;
        // an item that states BOTH values is a range/comparison, not a contradiction
        if (A.q.some((q) => q.unit === qa.unit && q.value === qb.value) || B.q.some((q) => q.unit === qa.unit && q.value === qa.value)) continue;
        found.push({ a: A.s, b: B.s, unit: qa.unit, valueA: qa.value, valueB: qb.value, score: jac + shared * 0.05, reason: `One says ${qa.value} ${qa.unit}${qa.value === 1 ? "" : "s"}, the other ${qb.value}.`.replace("currencys", "").replace("percents", "percent") });
        break;
      }
    }
  }
  return found.sort((x, y) => y.score - x.score).slice(0, max);
}
