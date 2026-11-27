/** Synthetic paragraphs wrapped in real file formats, plus protected/scanned/corrupt variants. No downloads or binary fixtures. */
import JSZip from "jszip";

/** Deterministic synthetic prose, unique by fixture ID and paragraph; no network or runtime-cache reads. */
export async function fixtureParagraphs(id: string, maxChars = 40_000): Promise<string[]> {
  const out: string[] = [];
  let size = 0;
  for (let index = 0; size < maxChars; index++) {
    const paragraph = `Synthetic document ${id}, observation ${index + 1}. The field team records a new sample, compares the measurements with earlier notes, and describes the result in a shared notebook. Each section includes a different station number and an explicit revision so readers can identify the observation and review its provenance. The next visit will test a separate route and record the weather, equipment condition, and remaining questions. This fixture contains invented prose for document parsing and retrieval tests.`;
    out.push(paragraph); size += paragraph.length;
  }
  return out;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const latin1 = (s: string) =>
  s.normalize("NFKD").replace(/[‘’‚]/g, "'").replace(/[“”„]/g, '"').replace(/[—–]/g, "-").replace(/…/g, "...").replace(/[^\x20-\x7e]/g, "");
const pdfEsc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

function wrap(text: string, width: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > width) {
      lines.push(cur);
      cur = w;
    } else cur = (cur + " " + w).trim();
  }
  if (cur) lines.push(cur);
  return lines;
}

export interface PdfOptions {
  title?: string;
  author?: string;
  /** Bookmarks (PDF outline): page is 1-based. */
  bookmarks?: Array<{ title: string; page: number }>;
  /** Pages without any text operators (image-only look). */
  noText?: boolean;
  /** Adds the Adobe ADEPT marker the DRM detector looks for. */
  adobeDrm?: boolean;
}

/** Minimal but valid PDF: Helvetica text pages (~50 lines each), optional Info dictionary and outline. */
export function makePdf(paragraphs: string[], opts: PdfOptions = {}): Buffer {
  const linesAll: string[] = [];
  for (const p of paragraphs) {
    linesAll.push(...wrap(latin1(p), 92), "");
  }
  const perPage = 48;
  const pageLines: string[][] = [];
  for (let i = 0; i < Math.max(linesAll.length, 1); i += perPage) pageLines.push(linesAll.slice(i, i + perPage));
  if (opts.noText) while (pageLines.length < 4) pageLines.push([]);
  const nPages = pageLines.length;

  // object ids: 1 catalog, 2 pages, 3 font, 4 info, then per page (page, content), then outlines
  const pageId = (i: number) => 5 + i * 2;
  const contentId = (i: number) => 6 + i * 2;
  const outlineRoot = 5 + nPages * 2;
  const marks = opts.bookmarks ?? [];
  const markId = (i: number) => outlineRoot + 1 + i;
  const objs: string[] = [];
  objs[1] = `<< /Type /Catalog /Pages 2 0 R${marks.length ? ` /Outlines ${outlineRoot} 0 R /PageMode /UseOutlines` : ""} >>`;
  objs[2] = `<< /Type /Pages /Kids [${pageLines.map((_, i) => `${pageId(i)} 0 R`).join(" ")}] /Count ${nPages} >>`;
  objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objs[4] = `<< ${opts.title ? `/Title (${pdfEsc(latin1(opts.title))}) ` : ""}${opts.author ? `/Author (${pdfEsc(latin1(opts.author))}) ` : ""}/Producer (pw-fixture) >>`;
  pageLines.forEach((lines, i) => {
    objs[pageId(i)] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId(i)} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`;
    const stream = opts.noText || !lines.length ? "0.8 g 50 50 500 600 re f" : `BT /F1 10 Tf 50 750 Td 14 TL ${lines.map((l) => `(${pdfEsc(l)}) Tj T*`).join(" ")} ET`;
    objs[contentId(i)] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  });
  if (marks.length) {
    objs[outlineRoot] = `<< /Type /Outlines /First ${markId(0)} 0 R /Last ${markId(marks.length - 1)} 0 R /Count ${marks.length} >>`;
    marks.forEach((m, i) => {
      objs[markId(i)] = `<< /Title (${pdfEsc(latin1(m.title))}) /Parent ${outlineRoot} 0 R${i > 0 ? ` /Prev ${markId(i - 1)} 0 R` : ""}${i < marks.length - 1 ? ` /Next ${markId(i + 1)} 0 R` : ""} /Dest [${pageId(Math.min(m.page, nPages) - 1)} 0 R /Fit] >>`;
    });
  }
  const size = objs.length;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < size; id++) {
    offsets[id] = Buffer.byteLength(out);
    out += `${id} 0 obj\n${objs[id]}\nendobj\n`;
  }
  const xrefAt = Buffer.byteLength(out);
  out += `xref\n0 ${size}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${size} /Root 1 0 R /Info 4 0 R${opts.adobeDrm ? " /Encrypt << /Filter /EBX_HANDLER /V 4 >>" : ""} >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

export interface EpubOptions {
  title: string;
  author: string;
  chapters: Array<{ title: string; paragraphs: string[]; headingInFile?: boolean }>;
  language?: string;
  date?: string;
  /** Adds META-INF/rights.xml (Adobe ADEPT). */
  drm?: boolean;
}

/** Valid EPUB 3 with nav TOC, a cover page, a copyright page and a table-of-contents page that must NOT be indexed. */
export async function makeEpub(o: EpubOptions): Promise<Buffer> {
  const z = new JSZip();
  z.file("mimetype", "application/epub+zip", { compression: "STORE" });
  z.file("META-INF/container.xml", '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  if (o.drm) z.file("META-INF/rights.xml", '<?xml version="1.0"?><adept:rights xmlns:adept="http://ns.adobe.com/adept"><adept:licenseToken/></adept:rights>');
  const page = (body: string, type?: string) => `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>x</title></head><body${type ? ` epub:type="${type}"` : ""}>${body}</body></html>`;
  z.file("OEBPS/cover.xhtml", page('<h1>COVER-PAGE-MARKER</h1><p>Cover image placeholder text that must not be indexed at all.</p>', "cover"));
  z.file("OEBPS/copyright.xhtml", page("<h1>Copyright</h1><p>COPYRIGHT-PAGE-MARKER All rights reserved. No part of this publication may be reproduced in any form without prior written permission of the publisher.</p>", "copyright-page"));
  const toc = [{ href: "copyright.xhtml", t: "Copyright" }, ...o.chapters.map((c, i) => ({ href: `ch${i + 1}.xhtml`, t: c.title }))];
  z.file("OEBPS/toc-page.xhtml", page(`<h1>Contents</h1>${toc.map((t) => `<p>${xml(t.t)}</p>`).join("")}`, "toc"));
  o.chapters.forEach((c, i) => z.file(`OEBPS/ch${i + 1}.xhtml`, page(`${c.headingInFile ? `<h1>${xml(c.title)}</h1>` : ""}${c.paragraphs.map((p) => `<p>${xml(p)}</p>`).join("")}`, "chapter")));
  z.file("OEBPS/nav.xhtml", page(`<nav epub:type="toc"><ol><li><a href="copyright.xhtml">Copyright</a></li>${o.chapters.map((c, i) => `<li><a href="ch${i + 1}.xhtml">${xml(c.title)}</a></li>`).join("")}</ol></nav>`));
  const items = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>',
    '<item id="copy" href="copyright.xhtml" media-type="application/xhtml+xml"/>',
    '<item id="tocp" href="toc-page.xhtml" media-type="application/xhtml+xml"/>',
    ...o.chapters.map((_, i) => `<item id="c${i + 1}" href="ch${i + 1}.xhtml" media-type="application/xhtml+xml"/>`),
  ];
  const spine = ["cover", "copy", "tocp", ...o.chapters.map((_, i) => `c${i + 1}`)].map((id) => `<itemref idref="${id}"/>`).join("");
  z.file("OEBPS/content.opf", `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:uuid:fixture</dc:identifier><dc:title>${xml(o.title)}</dc:title><dc:creator>${xml(o.author)}</dc:creator><dc:language>${o.language ?? "en"}</dc:language>${o.date ? `<dc:date>${o.date}</dc:date>` : ""}</metadata><manifest>${items.join("")}</manifest><spine>${spine}</spine></package>`);
  return z.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/** Minimal valid .docx with Heading 1/2 styles (mammoth maps them to <h1>/<h2>). */
export async function makeDocx(blocks: Array<{ style?: "Heading1" | "Heading2"; text: string }>): Promise<Buffer> {
  const z = new JSZip();
  z.file("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>');
  z.file("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  z.file("word/_rels/document.xml.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>');
  z.file("word/styles.xml", '<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/></w:style></w:styles>');
  const body = blocks.map((b) => `<w:p>${b.style ? `<w:pPr><w:pStyle w:val="${b.style}"/></w:pPr>` : ""}<w:r><w:t xml:space="preserve">${xml(b.text)}</w:t></w:r></w:p>`).join("");
  z.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`);
  return z.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

export const html = (title: string, paragraphs: string[], extra = "") =>
  `<!doctype html><html><head><title>${xml(title)}</title><script>window.LEAK_MARKER = "SCRIPT-CONTENT-MARKER";</script><style>.x{color:red}</style></head><body><nav>NAV-MARKER menu</nav><h1>${xml(title)}</h1>${paragraphs.map((p) => `<p>${xml(p)}</p>`).join("")}${extra}<footer>FOOTER-MARKER</footer></body></html>`;

/** Splits paragraphs into n roughly equal groups (for chapters). */
export function groups<T>(items: T[], n: number): T[][] {
  const size = Math.ceil(items.length / n);
  return Array.from({ length: n }, (_, i) => items.slice(i * size, (i + 1) * size)).filter((g) => g.length);
}
