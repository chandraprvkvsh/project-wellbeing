import { getDocumentProxy } from "unpdf";
import { drmError, pdfDrmReason } from "@/server/rag/drm";
import { DRM_MESSAGE, IngestError } from "@/server/rag/errors";
import { looksScanned, normaliseTypography } from "@/server/rag/clean";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface PdfParsed {
  text: string;
  /** Per-page text (bookmark headings included) — lets the caller strip running headers/footers page by page. */
  pages: string[];
  title: string | null;
  author: string | null;
  pageCount: number;
  outlineUsed: boolean;
}

const MAX_PAGES = 3000;
const PDF_TIMEOUT_MS = 6 * 60_000;
const PERMISSION_COPY = 0x10; // pdf.js PermissionFlag.COPY

async function destToPageIndex(pdf: any, dest: unknown): Promise<number | null> {
  try {
    let d: any = dest;
    if (typeof d === "string") d = await pdf.getDestination(d);
    if (!Array.isArray(d)) return null;
    const ref = d[0];
    if (ref && typeof ref === "object") return await pdf.getPageIndex(ref);
    if (typeof ref === "number") return ref;
  } catch {
    /* unresolvable destination */
  }
  return null;
}

/** PDF bookmarks → { pageIndex → headings } (levels 1–2): gives books real, citable chapter structure. */
async function readOutline(pdf: any): Promise<Map<number, Array<{ level: number; title: string }>>> {
  const map = new Map<number, Array<{ level: number; title: string }>>();
  let outline: any[] | null = null;
  try {
    outline = await pdf.getOutline();
  } catch {
    return map;
  }
  if (!outline?.length) return map;
  let count = 0;
  const walk = async (items: any[], level: number) => {
    for (const it of items) {
      if (count > 800) return;
      const title = String(it.title ?? "").replace(/\s+/g, " ").trim();
      if (title && level <= 2) {
        const idx = await destToPageIndex(pdf, it.dest);
        if (idx !== null) {
          count++;
          const list = map.get(idx) ?? [];
          list.push({ level, title });
          map.set(idx, list);
        }
      }
      if (it.items?.length && level < 2) await walk(it.items, level + 1);
    }
  };
  await walk(outline, 1);
  return map;
}

/**
 * Page-wise PDF text extraction with bounded memory and time. Refuses DRM / copy-restricted files, detects scans,
 * and injects the PDF's own bookmarks as Markdown headings so chapters become citable.
 */
export async function parsePdf(buf: Buffer): Promise<PdfParsed> {
  const drm = pdfDrmReason(buf);
  if (drm) throw drmError(drm);
  let pdf: any;
  try {
    pdf = await getDocumentProxy(new Uint8Array(buf));
  } catch (e) {
    const err = e as { name?: string; message?: string };
    if (err?.name === "PasswordException" || /password/i.test(err?.message ?? "")) throw new IngestError("drm", `Password-protected or encrypted PDF. ${DRM_MESSAGE}`);
    throw new IngestError("corrupt", `Malformed PDF: ${err?.message ?? "cannot be opened"}`);
  }
  try {
    const perms: number[] | null = await pdf.getPermissions().catch(() => null);
    if (perms && !perms.includes(PERMISSION_COPY)) throw new IngestError("drm", `This PDF disallows copying/text extraction (owner restrictions). ${DRM_MESSAGE}`);
    const n: number = pdf.numPages;
    if (n > MAX_PAGES) throw new IngestError("too_large", `PDF has ${n} pages (limit ${MAX_PAGES}).`);
    const outline = await readOutline(pdf);
    const started = Date.now();
    const parts: string[] = [];
    let chars = 0;
    for (let i = 1; i <= n; i++) {
      if (Date.now() - started > PDF_TIMEOUT_MS) throw new IngestError("timeout", `PDF parsing exceeded ${Math.round(PDF_TIMEOUT_MS / 60000)} minutes (page ${i}/${n}).`);
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      let text = "";
      for (const item of content.items as any[]) if (typeof item.str === "string") text += item.str + (item.hasEOL ? "\n" : "");
      page.cleanup();
      text = normaliseTypography(text).trim();
      chars += text.length;
      const heads = outline.get(i - 1);
      if (heads?.length) {
        const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        for (const h of heads) {
          // the bookmark title usually also starts the page text: drop that first line so it isn't repeated
          const first = text.split("\n", 1)[0] ?? "";
          if (first && norm(first) === norm(h.title)) text = text.slice(first.length).trimStart();
        }
        text = `${heads.map((h) => `\n\n${"#".repeat(h.level)} ${h.title}\n\n`).join("")}${text}`;
      }
      parts.push(text);
    }
    if (looksScanned(n, chars)) throw new IngestError("scanned_pdf", "No text layer found — this looks like a scanned/image-only PDF. OCR is not supported; use a copy with selectable text.");
    let title: string | null = null;
    let author: string | null = null;
    try {
      const meta = await pdf.getMetadata();
      const info = (meta?.info ?? {}) as Record<string, unknown>;
      if (typeof info.Title === "string" && info.Title.trim().length > 3 && !/^(untitled|microsoft word|document)/i.test(info.Title.trim())) title = info.Title.trim();
      if (typeof info.Author === "string" && info.Author.trim()) author = info.Author.trim();
    } catch {
      /* metadata is optional */
    }
    return { text: parts.join("\n\n"), pages: parts, title, author, pageCount: n, outlineUsed: outline.size > 0 };
  } finally {
    await pdf.destroy?.().catch?.(() => undefined);
  }
}
