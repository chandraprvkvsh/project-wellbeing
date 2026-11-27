import JSZip from "jszip";
import * as cheerio from "cheerio";
import path from "node:path";
import { stripHiddenHtml } from "@/server/rag/hygiene";
import { htmlToMarkdown } from "@/server/rag/parsers/markdown";
import { drmError, epubDrmReason } from "@/server/rag/drm";
import { isFrontBackMatter } from "@/server/rag/clean";

export interface EpubParsed {
  markdown: string;
  title: string | null;
  author: string | null;
  language: string | null;
  year: number | null;
}

const NON_CONTENT_TYPE = /\b(cover|toc|copyright-page|titlepage|halftitlepage|title-page|dedication|index|colophon|acknowledgments|other-credits|loi|lot|loa|lov|bibliography)\b/i;
const NON_CONTENT_FILE = /(^|\/)(cover|titlepage|title_page|copyright|colophon|toc|nav)[^/]*\.(x?html?)$/i;

interface TocEntry {
  title: string;
  depth: number;
}

/**
 * EPUB → Markdown. Follows the OPF spine; chapter headings come from the (nested) TOC — nav.xhtml or toc.ncx — or from in-file
 * headings. Skips covers / tables of contents / copyright pages / indexes. Refuses DRM-protected books (never decrypts).
 */
export async function parseEpub(buf: Buffer): Promise<EpubParsed> {
  const zip = await JSZip.loadAsync(buf);
  const read = async (p: string) => {
    const f = zip.file(decodeURIComponent(p));
    return f ? f.async("string") : null;
  };
  const drm = epubDrmReason(zip, await read("META-INF/encryption.xml"));
  if (drm) throw drmError(drm);

  const container = await read("META-INF/container.xml");
  if (!container) throw new Error("Invalid EPUB: missing META-INF/container.xml");
  const opfPath = cheerio.load(container, { xmlMode: true })("rootfile").attr("full-path");
  if (!opfPath) throw new Error("Invalid EPUB: no OPF rootfile");
  const opf = await read(opfPath);
  if (!opf) throw new Error("Invalid EPUB: OPF not found");
  const $ = cheerio.load(opf, { xmlMode: true });
  const baseDir = path.posix.dirname(opfPath);
  const meta = (sel: string) => $(`metadata > ${sel.replace(":", "\\:")}, metadata ${sel.split(":").pop()}`).first().text().trim() || null;
  const title = meta("dc:title");
  const author = meta("dc:creator");
  const language = meta("dc:language");
  const dateMatch = (meta("dc:date") ?? "").match(/(1[5-9]\d{2}|20\d{2})/);
  const year = dateMatch ? Number(dateMatch[1]) : null;

  const manifest = new Map<string, { href: string; type: string; props: string }>();
  $("manifest > item").each((_, it) => void manifest.set($(it).attr("id")!, { href: $(it).attr("href")!, type: $(it).attr("media-type") ?? "", props: $(it).attr("properties") ?? "" }));

  // TOC (nested): file path → first entry that points into it
  const toc = new Map<string, TocEntry>();
  const addToc = (basePath: string, href: string, title: string, depth: number) => {
    const file = href.split("#")[0];
    if (!file || !title) return;
    const key = path.posix.normalize(path.posix.join(path.posix.dirname(basePath), file));
    if (!toc.has(key)) toc.set(key, { title, depth });
  };
  const nav = [...manifest.values()].find((m) => m.props.includes("nav"));
  const ncxId = $("spine").attr("toc");
  const ncx = ncxId ? manifest.get(ncxId) : [...manifest.values()].find((m) => m.type === "application/x-dtbncx+xml");
  try {
    if (nav) {
      const navPath = path.posix.join(baseDir, nav.href);
      const n = cheerio.load((await read(navPath)) ?? "");
      const root = n("nav[epub\\:type='toc'], nav#toc, nav").first();
      const walk = (ol: cheerio.Cheerio<any>, depth: number) => {
        ol.children("li").each((_, li) => {
          const a = n(li).children("a, span").first();
          addToc(navPath, a.attr("href") ?? "", a.text().replace(/\s+/g, " ").trim(), depth);
          const sub = n(li).children("ol").first();
          if (sub.length) walk(sub, depth + 1);
        });
      };
      walk(root.children("ol").first(), 0);
    } else if (ncx) {
      const ncxPath = path.posix.join(baseDir, ncx.href);
      const n = cheerio.load((await read(ncxPath)) ?? "", { xmlMode: true });
      n("navPoint").each((_, np) => {
        const depth = n(np).parents("navPoint").length;
        addToc(ncxPath, n(np).children("content").attr("src") ?? "", n(np).children("navLabel").first().text().replace(/\s+/g, " ").trim(), depth);
      });
    }
  } catch {
    /* TOC is best-effort */
  }

  const parts: string[] = [];
  const spineItems = $("spine > itemref").map((_, r) => ({ id: $(r).attr("idref")!, linear: $(r).attr("linear") })).get();
  for (const ref of spineItems) {
    const item = manifest.get(ref.id);
    if (!item || !/x?html/.test(item.type) || ref.linear === "no") continue;
    const rel = path.posix.normalize(path.posix.join(baseDir, item.href));
    if (NON_CONTENT_FILE.test(rel) || item.props.includes("nav")) continue;
    const html = await read(rel);
    if (!html) continue;
    const bodyType = html.match(/<(?:body|section)[^>]*epub:type="([^"]+)"/i)?.[1] ?? "";
    const entry = toc.get(path.posix.normalize(path.posix.join(baseDir, item.href)).replace(/^\.\//, "")) ?? toc.get(rel);
    if ((bodyType && NON_CONTENT_TYPE.test(bodyType) && !/\b(chapter|part|prologue|epilogue|introduction|foreword|preface)\b/i.test(bodyType)) || (entry && isFrontBackMatter(entry.title))) continue;
    const { markdown } = htmlToMarkdown(stripHiddenHtml(html));
    if (markdown.length < 40) continue;
    const hasHeading = /^#{1,3} /m.test(markdown.slice(0, 400));
    parts.push(entry && !hasHeading ? `${"#".repeat(Math.min(entry.depth + 1, 3))} ${entry.title}\n\n${markdown}` : markdown);
  }
  if (!parts.length) throw new Error("EPUB contains no readable chapters");
  return { markdown: parts.join("\n\n"), title, author, language, year };
}
