import * as cheerio from "cheerio";

export interface JatsParsed {
  markdown: string;
  title: string | null;
  author: string | null;
  year: number | null;
  license: string | null;
}

/** Parses JATS XML (PubMed Central / Europe PMC open-access full text) into Markdown with section headings. */
export function parseJats(xml: string): JatsParsed {
  const $ = cheerio.load(xml, { xmlMode: true });
  const title = $("article-meta title-group article-title").first().text().replace(/\s+/g, " ").trim() || null;
  const authors = $("article-meta contrib-group contrib[contrib-type=author]")
    .slice(0, 3)
    .map((_, c) => `${$(c).find("given-names").first().text()} ${$(c).find("surname").first().text()}`.trim())
    .get()
    .filter(Boolean);
  const total = $("article-meta contrib-group contrib[contrib-type=author]").length;
  const author = authors.length ? authors.join(", ") + (total > 3 ? " et al." : "") : null;
  const yearText = $("article-meta pub-date year").first().text();
  const year = /^\d{4}$/.test(yearText) ? Number(yearText) : null;
  const license = $("article-meta license").first().attr("xlink:href") ?? null;

  const out: string[] = [];
  if (title) out.push(`# ${title}`);
  const abstract = $("article-meta abstract").first();
  if (abstract.length) {
    out.push("## Abstract");
    abstract.find("p").each((_, p) => void out.push($(p).text().replace(/\s+/g, " ").trim()));
  }
  const walkSec = (el: cheerio.Cheerio<any>, depth: number) => {
    el.children().each((_, child) => {
      const c = $(child);
      const tag = (child as any).name as string;
      if (tag === "sec") {
        const t = c.children("title").first().text().replace(/\s+/g, " ").trim();
        if (t) out.push(`${"#".repeat(Math.min(depth + 1, 6))} ${t}`);
        walkSec(c, depth + 1);
      } else if (tag === "p") {
        const t = c.clone().find("xref,ext-link[ext-link-type=uri]").each((_, x) => void $(x).replaceWith($(x).text())).end().text().replace(/\s+/g, " ").trim();
        if (t) out.push(t);
      } else if (tag === "list") {
        c.find("list-item").each((_, li) => void out.push(`- ${$(li).text().replace(/\s+/g, " ").trim()}`));
      }
    });
  };
  const body = $("article > body").first();
  if (body.length) walkSec(body, 1);
  return { markdown: out.join("\n\n"), title, author, year, license };
}
