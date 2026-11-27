export function timeAgo(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((+now - +new Date(iso)) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} d ago`;
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function pct(n: number | null | undefined): string {
  return n == null ? "—" : `${Math.round(n * 100)}%`;
}

export function num(n: number | null | undefined, digits = 2): string {
  return n == null ? "—" : n.toFixed(digits);
}

export function firstLine(markdown: string, max = 140): string {
  for (const raw of markdown.split("\n")) {
    const line = raw.replace(/^[#>\-*\s\d.]+/, "").replace(/[*_`]/g, "").trim();
    if (line && !line.startsWith("<!--")) return line.length > max ? `${line.slice(0, max - 1)}…` : line;
  }
  return "";
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}

/** First real sentence of a context document's body — ignores headings, comments and the title itself (templates start empty). */
export function bodyPreview(markdown: string, title: string, max = 200): string {
  const t = title.trim().toLowerCase();
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("<!--") || line.startsWith("-->") || line === "---" || line.toLowerCase() === t) continue;
    const clean = line.replace(/^[>\-*\s\d.]+/, "").replace(/[*_`]/g, "").trim();
    if (!clean) continue;
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  }
  return "";
}

/** Plain-text snippet: strips Markdown punctuation and collapses whitespace (for search result subtitles). */
export function plainSnippet(text: string, max = 100): string {
  const t = text.replace(/<!--[\s\S]*?-->/g, " ").replace(/[#*_`>|\-]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
