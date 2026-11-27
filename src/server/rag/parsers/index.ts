import path from "node:path";
import mammoth from "mammoth";
import sanitizeHtml from "sanitize-html";
import type { FileFormat } from "@/server/rag/types";
import { htmlToMarkdown } from "@/server/rag/parsers/markdown";
import { parseEpub } from "@/server/rag/parsers/epub";
import { parseJats } from "@/server/rag/parsers/jats";
import { parsePdf } from "@/server/rag/parsers/pdf";
import { drmError, officeEncryptedReason } from "@/server/rag/drm";
import { normaliseTypography } from "@/server/rag/clean";
import { decodeText, stripHiddenHtml, stripHiddenMarkdown, stripInvisible } from "@/server/rag/hygiene";

export interface ParsedFile {
  /** Markdown-ish text (headings as #) or plain text for txt/pdf. */
  text: string;
  /** true when the text still has hard-wrapped lines (plain text / PDF) and needs un-wrapping + heading heuristics. */
  plain: boolean;
  title?: string | null;
  author?: string | null;
  year?: number | null;
  license?: string | null;
  language?: string | null;
  pageCount?: number;
  outlineUsed?: boolean;
  /** PDF only: per-page text for header/footer stripping. */
  pages?: string[];
}

export function formatFromName(name: string, mime?: string | null): FileFormat | null {
  const ext = path.extname(name).toLowerCase();
  const m = (mime ?? "").split(";")[0].trim().toLowerCase();
  if (ext === ".pdf" || m === "application/pdf") return "pdf";
  if (ext === ".epub" || m === "application/epub+zip") return "epub";
  if (ext === ".docx") return "docx";
  if (ext === ".md" || ext === ".markdown") return "md";
  if (ext === ".html" || ext === ".htm" || m === "text/html") return "html";
  if (ext === ".xml" || m === "application/xml" || m === "text/xml") return "jats";
  if (ext === ".txt" || m === "text/plain") return "txt";
  return null;
}

const SANITIZE = {
  allowedTags: ["h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "ul", "ol", "li", "blockquote", "pre", "code", "em", "strong", "table", "thead", "tbody", "tr", "th", "td", "div", "section", "article", "main", "title", "head", "body", "html", "meta"],
  allowedAttributes: { meta: ["property", "content"] },
  disallowedTagsMode: "discard" as const,
  // Drop the *content* of boilerplate elements too (discard mode alone keeps their text).
  nonTextTags: ["script", "style", "textarea", "option", "noscript", "nav", "header", "footer", "aside", "form", "button", "svg", "iframe", "template"],
};

/** Parses a file buffer into normalised, hygienic text (no invisible characters / hidden HTML). Throws Error with a human-readable message on malformed input. */
export async function parseBuffer(buf: Buffer, format: FileFormat): Promise<ParsedFile> {
  const parsed = await parseBufferRaw(buf, format);
  parsed.text = stripInvisible(parsed.text);
  if (parsed.pages) parsed.pages = parsed.pages.map(stripInvisible);
  return parsed;
}

async function parseBufferRaw(buf: Buffer, format: FileFormat): Promise<ParsedFile> {
  switch (format) {
    case "pdf": {
      const p = await parsePdf(buf);
      return { text: p.text, plain: true, pages: p.pages, title: p.title, author: p.author, pageCount: p.pageCount, outlineUsed: p.outlineUsed };
    }
    case "docx": {
      const enc = officeEncryptedReason(buf);
      if (enc) throw drmError(enc);
      const res = await mammoth.convertToHtml({ buffer: buf }).catch((e: Error) => {
        throw new Error(`Malformed DOCX: ${e.message}`);
      });
      const { markdown } = htmlToMarkdown(res.value);
      return { text: markdown, plain: false };
    }
    case "epub": {
      const e = await parseEpub(buf).catch((err: Error) => {
        throw new Error(`Malformed EPUB: ${err.message}`);
      });
      return { text: normaliseTypography(e.markdown), plain: false, title: e.title, author: e.author, language: e.language, year: e.year };
    }
    case "html": {
      const raw = stripHiddenHtml(decodeText(buf).text);
      const { markdown, title } = htmlToMarkdown(sanitizeHtml(raw, SANITIZE));
      return { text: markdown, plain: false, title };
    }
    case "jats": {
      const j = parseJats(decodeText(buf).text);
      if (!j.markdown) throw new Error("XML contained no article body");
      return { text: j.markdown, plain: false, title: j.title, author: j.author, year: j.year, license: j.license };
    }
    case "md":
      return { text: stripHiddenMarkdown(decodeText(buf).text), plain: false };
    case "txt":
      return { text: decodeText(buf).text, plain: true };
  }
}
