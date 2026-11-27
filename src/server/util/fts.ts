/**
 * Builds an OR-style `to_tsquery('english', …)` string from free text (so one missing word doesn't zero out
 * lexical recall the way plainto_tsquery's AND semantics would). Returns null when nothing usable remains.
 */
const STOP = new Set(["the", "and", "for", "are", "but", "not", "you", "all", "can", "had", "her", "was", "one", "our", "out", "has", "have", "with", "this", "that", "what", "when", "how", "why", "who", "should", "would", "could", "about", "from", "they", "them", "their", "your", "will", "there", "which", "into", "does", "did", "its", "been", "being", "than", "then", "some", "just", "more", "most", "very", "also", "make", "help", "think", "want", "need"]);

export function orTsQuery(text: string, maxTerms = 24): string | null {
  const tokens = (text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((t) => !STOP.has(t));
  const uniq = [...new Set(tokens)].slice(0, maxTerms);
  return uniq.length ? uniq.join(" | ") : null;
}
