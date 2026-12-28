import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import { removeFootnotes } from "@/server/rag/hygiene";

/**
 * Converts (sanitised) HTML into lightweight Markdown where headings become `#`..`######` lines.
 * All HTML-ish parsers (html, docx, epub, jats→html) funnel through this so structure handling is uniform.
 */
const DROP = "script,style,noscript,nav,header,footer,aside,form,iframe,svg,canvas,template,button,select,input,figure>figcaption,.sidebar,.advert,.ads,.cookie,[role=navigation],[aria-hidden=true]";

export function htmlToMarkdown(html: string): { markdown: string; title: string | null } {
  const $ = cheerio.load(html);
  $(DROP).remove();
  // bare superscript numbers / bracketed numbers that point at a footnote: <sup>12</sup>, <sup>[3]</sup>, <sup><a href="#n3">3</a></sup>
  removeFootnotes($); // also for DOCX/EPUB html that never went through stripHiddenHtml
  $("*").contents().filter((_, n) => n.type === "comment").remove();
  const title = ($("meta[property='og:title']").attr("content") || $("title").first().text() || $("h1").first().text() || "").trim() || null;
  const root: cheerio.Cheerio<any> = $("article").first().length ? $("article").first() : $("main").first().length ? $("main").first() : $("body").first().length ? $("body").first() : $.root();

  const out: string[] = [];
  const text = (n: AnyNode) => $(n).text().replace(/\s+/g, " ").trim();
  const walk = (node: AnyNode): void => {
    if (node.type === "text") {
      const t = (node as unknown as { data: string }).data.replace(/\s+/g, " ").trim();
      if (t) out.push(t);
      return;
    }
    if (node.type !== "tag") return;
    const tag = (node as unknown as { name: string }).name.toLowerCase();
    if (/^h[1-6]$/.test(tag)) {
      const t = text(node);
      if (t) out.push(`\n\n${"#".repeat(Number(tag[1]))} ${t}\n\n`);
      return;
    }
    if (tag === "p" || tag === "blockquote" || tag === "pre") {
      const t = tag === "pre" ? $(node).text().trim() : text(node);
      if (t) out.push(`\n\n${tag === "blockquote" ? "> " : ""}${t}\n\n`);
      return;
    }
    if (tag === "li") {
      const t = text(node);
      if (t) out.push(`\n- ${t}`);
      return;
    }
    if (tag === "tr") {
      const cells = $(node).children("th,td").map((_, c) => text(c)).get().filter(Boolean);
      if (cells.length) out.push(`\n${cells.join(" | ")}`);
      return;
    }
    if (tag === "br") {
      out.push("\n");
      return;
    }
    const children = (node as unknown as { children?: AnyNode[] }).children ?? [];
    const block = ["div", "section", "ul", "ol", "table", "tbody", "thead", "dl", "dd", "dt", "body", "main", "article"].includes(tag);
    if (block) out.push("\n\n");
    children.forEach(walk);
    if (block) out.push("\n\n");
  };
  walk(root.get(0) as AnyNode);
  const markdown = out.join(" ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { markdown, title };
}
