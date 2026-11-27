/** Inline citation labels used by the model: P personal context, M memory, C conversation, K knowledge, U user document, W web. */
const GROUP_RE = /\[((?:[PMCKUW]\d{1,3})(?:\s*[,;]\s*[PMCKUW]\d{1,3})*)\]/g;
const FENCE_RE = /(```[\s\S]*?(?:```|$)|`[^`\n]+`)/;

export const CITE_HREF_PREFIX = "cite:";

/** Extract every distinct label mentioned in a text (outside code), in order of appearance. */
export function extractCitationLabels(text: string): string[] {
  const out: string[] = [];
  text.split(FENCE_RE).forEach((seg, i) => {
    if (i % 2 === 1) return;
    for (const m of seg.matchAll(GROUP_RE)) for (const l of m[1].split(/\s*[,;]\s*/)) if (!out.includes(l)) out.push(l);
  });
  return out;
}

/**
 * Rewrites `[K1]` / `[K1, P2]` into markdown links (`[K1](cite:K1)`) so the markdown renderer can turn
 * them into clickable chips. Text inside code spans/blocks is left untouched.
 */
export function linkifyCitations(text: string): string {
  return text
    .split(FENCE_RE)
    .map((seg, i) => {
      if (i % 2 === 1) return seg;
      return seg.replace(GROUP_RE, (_, group: string) =>
        group
          .split(/\s*[,;]\s*/)
          .map((l) => `[${l}](${CITE_HREF_PREFIX}${l})`)
          .join(""),
      );
    })
    .join("");
}

export function labelKind(label: string): "personal" | "memory" | "conversation" | "knowledge" | "document" | "web" {
  switch (label[0]) {
    case "P":
      return "personal";
    case "M":
      return "memory";
    case "C":
      return "conversation";
    case "U":
      return "document";
    case "W":
      return "web";
    default:
      return "knowledge";
  }
}
