/**
 * Privacy guard for search queries. The planner prompt is told to generalise personal details; this deterministic
 * scrubber is the second line of defence: it removes contact data and identifier-like strings before anything
 * is sent to a web search tool.
 */
const PATTERNS: Array<[string, RegExp]> = [
  ["email", /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi],
  ["url_credentials", /\bhttps?:\/\/[^\s/@]+:[^\s/@]+@\S+/gi],
  ["card_number", /\b(?:\d[ -]?){13,19}\b/g],
  ["ssn", /\b\d{3}-\d{2}-\d{4}\b/g],
  ["phone", /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\d{2,4}[\s.-])\d{3,4}[\s.-]\d{3,4}\b/g],
  ["long_number", /\b\d{9,}\b/g],
  // exact personal money figures ($240,000 / €85000): public figures in queries are small, rounded ("$3M"), and kept
  ["money_amount", /[$€£₹]\s?\d{1,3}(?:,\d{3})+(?:\.\d+)?|[$€£₹]\s?\d{5,}(?:\.\d+)?/g],
  ["ip_address", /\b\d{1,3}(?:\.\d{1,3}){3}\b/g],
];

export interface ScrubResult {
  query: string;
  removed: string[];
}

export function scrubQuery(input: string, maxLen = 220): ScrubResult {
  let q = input;
  const removed: string[] = [];
  for (const [name, re] of PATTERNS) {
    q = q.replace(re, () => {
      removed.push(name);
      return " ";
    });
  }
  q = q.replace(/\s+/g, " ").trim();
  if (q.length > maxLen) q = q.slice(0, maxLen).replace(/\s+\S*$/, "");
  return { query: q, removed };
}

/** First-person markers that suggest a query still carries the user's private situation. */
const FIRST_PERSON = /\b(my|mine|i am|i'm|i have|i've|we have|our|myself)\b/i;
export function looksPersonal(query: string): boolean {
  return FIRST_PERSON.test(query);
}
