import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { chunkDocument, splitSentences } from "@/server/rag/chunker";
import { parseRobots, robotsAllows, assertPublicUrl } from "@/server/rag/download";
import { loadManifest } from "@/server/rag/manifest";
import { parseBuffer } from "@/server/rag/parsers";
import { HeuristicReranker } from "@/server/rag/reranker";
import { buildOrTsQuery, fuse } from "@/server/rag/search";
import { detectHeading, stripGutenberg, structureText } from "@/server/rag/structure";
import { embeddingText, type RawHit } from "@/server/rag/types";

const para = (s: string, n: number) => Array.from({ length: n }, (_, i) => `${s} Sentence number ${i + 1} adds some more detail about the subject. `).join("").trim();

describe("structure detection", () => {
  it("strips the Project Gutenberg header/footer and reads catalogue fields", () => {
    const raw = "Title: Test Book\nAuthor: A. Writer\nTranslator: T. Ranslator\n\n*** START OF THE PROJECT GUTENBERG EBOOK TEST ***\nBody text here.\n*** END OF THE PROJECT GUTENBERG EBOOK TEST ***\nlicense junk";
    const { text, info } = stripGutenberg(raw);
    expect(text.trim()).toBe("Body text here.");
    expect(info).toEqual({ title: "Test Book", author: "A. Writer", translator: "T. Ranslator" });
  });

  it.each([
    ["BOOK II", 1], ["THE FIRST BOOK", 1], ["Part III", 1], ["CHAPTER IV", 2], ["Letter 12", 2], ["## Methods", 2], ["PREFACE", 2], ["XIV", 2], ["Chapter 7.", null === null ? 2 : 2],
  ])("detects heading %s", (line, level) => expect(detectHeading(line)?.level).toBe(level));

  it.each(["Letter from Mr. Benjamin Vaughan concerning the matter.", "This is an ordinary sentence of prose.", "Introduction to the theory of everything and more words", "2. Therefore the sentence-makers have the text"])("does not treat %s as a heading", (line) => expect(detectHeading(line)).toBeNull());

  it("accepts very long markdown headings (paper titles) but not long plain lines", () => {
    const long = "A".repeat(150);
    expect(detectHeading(`# ${long}`)).not.toBeNull();
    expect(detectHeading(long)).toBeNull();
  });

  it("builds heading paths, re-flows hard-wrapped plain text and drops tables of contents", () => {
    const body = [
      "CONTENTS", "", "BOOK I", "BOOK II", "BOOK III", "BOOK IV", "",
      "BOOK I", "", "CHAPTER 1", "", "The first chapter begins here and it runs long enough to count as a real section\nwith hard wrapped lines that must be joined back together into prose.", "",
      "CHAPTER 2", "", "The second chapter talks about something else entirely, also with enough words to be a real section body.", "",
      "BOOK II", "", "CHAPTER 1", "", "A different book has its own first chapter, which must not be confused with the first one above at all.",
    ].join("\n");
    const doc = structureText({ text: body, plain: true });
    const paths = doc.sections.map((s) => s.path.join(" > "));
    expect(paths).toContain("BOOK I > CHAPTER 1");
    expect(paths).toContain("BOOK II > CHAPTER 1");
    expect(doc.sections.find((s) => s.path.join() === "BOOK I,CHAPTER 1")!.text).toContain("with hard wrapped lines that must");
    expect(doc.sections.find((s) => s.path.join() === "BOOK I,CHAPTER 1")!.text).not.toContain("\n");
  });

  it("treats a single top-level heading as the title, not a chapter", () => {
    const doc = structureText({ text: `# My Paper\n\n## Abstract\n\n${para("Abstract text.", 6)}\n\n## Methods\n\n${para("Methods text.", 6)}`, plain: false });
    expect(doc.sections.map((s) => s.path)).toEqual([["Abstract"], ["Methods"]]);
    expect(doc.title).toBe("My Paper");
  });

  it("detects numbered chapters with numbered verses (verse-style)", () => {
    const text = `PART 1.\n\n1. 1. The way that can be told is not the eternal way, and the name that can be named is not the name.\n\n2. The second verse continues the first chapter with more words in it.\n\n2. 1. All in the world know the beauty of the beautiful, and in doing this they have the idea of the ugly.`;
    const doc = structureText({ text, plain: true });
    expect(doc.sections.map((s) => s.path.join(" > "))).toEqual(["PART 1. > Chapter 1", "PART 1. > Chapter 2"]);
  });

  it("does not mistake a lone PART/BOOK heading for the document title", () => {
    const doc = structureText({ text: `PART 1.\n\n${para("Only part.", 6)}`, plain: true });
    expect(doc.sections[0].path).toEqual(["PART 1."]);
  });
});

describe("chunker", () => {
  const doc = structureText({
    text: [`# Title`, `## Part One`, para("Alpha beta gamma.", 60), `## Part Two`, para("Delta epsilon zeta.", 60), `### Sub Section`, para("Eta theta iota.", 40)].join("\n\n"),
    plain: false,
  });
  const chunks = chunkDocument(doc, { title: "Test Doc", author: "Some Author", publicationYear: 1999, docType: "book" });

  it("produces chunks within the token budget, each carrying full metadata", () => {
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) {
      expect(c.tokenCount).toBeLessThanOrEqual(520 * 1.3);
      expect(c.title).toBe("Test Doc");
      expect(c.author).toBe("Some Author");
      expect(c.publicationYear).toBe(1999);
      expect(c.docType).toBe("book");
      expect(c.contentHash).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i));
  });

  it("never crosses section boundaries and keeps the heading path", () => {
    const partTwo = chunks.filter((c) => c.chapter === "Part Two");
    expect(partTwo.length).toBeGreaterThan(0);
    for (const c of partTwo) expect(c.content).not.toContain("Alpha beta gamma");
    expect(chunks.some((c) => c.chapter === "Part Two" && c.section === "Sub Section")).toBe(true);
  });

  it("does not cut sentences in half and overlaps consecutive chunks", () => {
    for (const c of chunks) expect(c.content.trim()).toMatch(/[.!?]$/);
    const a = chunks.find((c) => c.chapter === "Part One")!;
    const b = chunks.filter((c) => c.chapter === "Part One")[1];
    const tail = splitSentences(a.content).slice(-1)[0];
    expect(b.content).toContain(tail);
  });

  it("is deterministic (same input ⇒ same hashes) and keeps raw text free of the embedding header", () => {
    const again = chunkDocument(doc, { title: "Test Doc", author: "Some Author", publicationYear: 1999, docType: "book" });
    expect(again.map((c) => c.contentHash)).toEqual(chunks.map((c) => c.contentHash));
    expect(chunks[0].content.startsWith("Test Doc")).toBe(false);
    expect(embeddingText(chunks[0])).toContain("Test Doc — Some Author — Part One");
  });

  it("merges tiny trailing fragments instead of emitting one-line chunks", () => {
    const d = structureText({ text: `## A\n\n${para("Long content here.", 30)}\n\nTiny tail.`, plain: false });
    const cs = chunkDocument(d, { title: "t" });
    expect(cs.every((c) => c.tokenCount >= 25)).toBe(true);
  });

  it("splits abbreviations correctly", () => {
    expect(splitSentences("Dr. Smith went home. He slept.")).toEqual(["Dr. Smith went home.", "He slept."]);
  });
});

describe("parsers", () => {
  it("parses JATS (PMC) XML into sections with licence, author and year", async () => {
    const xml = `<article><front><article-meta><title-group><article-title>Habits and Health</article-title></title-group>
      <contrib-group><contrib contrib-type="author"><name><surname>Doe</surname><given-names>Jane</given-names></name></contrib></contrib-group>
      <pub-date><year>2015</year></pub-date><permissions><license xlink:href="http://creativecommons.org/licenses/by/4.0"><license-p>CC BY</license-p></license></permissions>
      <abstract><p>We study habits in depth.</p></abstract></article-meta></front>
      <body><sec><title>Introduction</title><p>Habits are automatic behaviours <xref>[1]</xref>.</p><sec><title>Background</title><p>More on the background.</p></sec></sec></body></article>`;
    const p = await parseBuffer(Buffer.from(xml), "jats");
    expect(p.title).toBe("Habits and Health");
    expect(p.author).toBe("Jane Doe");
    expect(p.year).toBe(2015);
    expect(p.license).toContain("creativecommons.org/licenses/by/4.0");
    expect(p.text).toMatch(/## Abstract/);
    expect(p.text).toMatch(/### Background/);
    expect(p.text).not.toContain("[1]".repeat(2));
  });

  it("parses HTML: sanitises scripts/nav and keeps headings", async () => {
    const html = `<html><head><title>Page</title><script>alert(1)</script></head><body><nav>MENU LINKS</nav><h1>Main</h1><p>Hello <b>world</b>.</p><script>evil()</script><h2>Part</h2><p>Second paragraph.</p></body></html>`;
    const p = await parseBuffer(Buffer.from(html), "html");
    expect(p.text).toContain("# Main");
    expect(p.text).toContain("Hello world.");
    expect(p.text).not.toMatch(/alert|evil|MENU LINKS/);
  });

  it("parses EPUB in spine order with TOC titles", async () => {
    const zip = new JSZip();
    zip.file("META-INF/container.xml", `<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>`);
    zip.file("OEBPS/content.opf", `<package><metadata><dc:title>My Book</dc:title><dc:creator>An Author</dc:creator></metadata>
      <manifest><item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/></manifest>
      <spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`);
    zip.file("OEBPS/nav.xhtml", `<html><body><nav><ol><li><a href="c1.xhtml">First Chapter</a></li><li><a href="c2.xhtml">Second Chapter</a></li></ol></nav></body></html>`);
    zip.file("OEBPS/c1.xhtml", `<html><body><p>${"Chapter one body text. ".repeat(10)}</p></body></html>`);
    zip.file("OEBPS/c2.xhtml", `<html><body><p>${"Chapter two body text. ".repeat(10)}</p></body></html>`);
    const p = await parseBuffer(await zip.generateAsync({ type: "nodebuffer" }), "epub");
    expect(p.title).toBe("My Book");
    expect(p.author).toBe("An Author");
    expect(p.text.indexOf("First Chapter")).toBeLessThan(p.text.indexOf("Second Chapter"));
    expect(p.text).toMatch(/# First Chapter/);
  });

  it("preserves DOCX conversion with the patched command-line parser dependency", async () => {
    const zip = new JSZip();
    zip.file("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    zip.file("_rels/.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    zip.file("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Fictional document for safe parser compatibility verification.</w:t></w:r></w:p></w:body></w:document>');
    const result = await parseBuffer(await zip.generateAsync({ type: "nodebuffer" }), "docx");
    expect(result.text).toContain("Fictional document");
  });

  it("reports malformed files with a clear error instead of crashing", async () => {
    await expect(parseBuffer(Buffer.from("definitely not a pdf"), "pdf")).rejects.toThrow(/Malformed PDF/);
    await expect(parseBuffer(Buffer.from("not a zip"), "epub")).rejects.toThrow(/Malformed EPUB/);
    await expect(parseBuffer(Buffer.from("not a zip"), "docx")).rejects.toThrow(/Malformed DOCX/);
  });
});

describe("robots.txt + SSRF guard", () => {
  const rules = parseRobots("User-agent: *\nDisallow: /private\nAllow: /private/ok\n\nUser-agent: badbot\nDisallow: /");
  it("honours Allow/Disallow with longest-match precedence", () => {
    expect(robotsAllows(rules, "/books/1")).toBe(true);
    expect(robotsAllows(rules, "/private/x")).toBe(false);
    expect(robotsAllows(rules, "/private/ok/file")).toBe(true);
  });
  it("blocks local/private addresses and non-http schemes", async () => {
    await expect(assertPublicUrl("http://localhost:3000/x")).rejects.toThrow();
    await expect(assertPublicUrl("http://127.0.0.1/x")).rejects.toThrow();
    await expect(assertPublicUrl("http://10.0.0.5/x")).rejects.toThrow();
    await expect(assertPublicUrl("file:///etc/passwd")).rejects.toThrow();
  });
});

describe("search primitives", () => {
  it("builds a safe OR tsquery (no operators leak from user input)", () => {
    expect(buildOrTsQuery("How do habits form? (drop table; --)")).toBe("how | habits | form | drop | table");
    expect(buildOrTsQuery("?! ..")).toBeNull();
  });
  const hit = (id: string, vr: number | null, lr: number | null): RawHit => ({
    chunkId: id, documentId: "d", sourceId: "s", chunkIndex: 0, content: id, title: "t", author: null, chapter: null, section: null, publicationYear: null, docType: null,
    visibility: "PUBLIC", suspicious: false, duplicate: false, sourceTitle: "t", sourceType: "book", category: "x", authority: 0.5, license: null, tier: null, vectorScore: vr ? 1 / vr : null, lexicalScore: lr ? 1 / lr : null, vectorRank: vr, lexicalRank: lr, fusedScore: 0,
  });
  it("fuses vector and lexical ranks: agreement beats a single strong signal", () => {
    const fused = fuse([hit("a", 1, null), hit("b", 2, null), hit("c", 3, null)], [hit("c", null, 1), hit("d", null, 2)]);
    expect(fused.map((h) => h.chunkId).slice(0, 2)).toEqual(expect.arrayContaining(["a", "c"]));
    expect(fused.find((h) => h.chunkId === "c")!.fusedScore).toBeGreaterThan(fused.find((h) => h.chunkId === "b")!.fusedScore);
    expect(Math.max(...fused.map((h) => h.fusedScore))).toBeLessThanOrEqual(1);
  });
  it("heuristic reranker prefers passages covering the query terms", async () => {
    const r = await new HeuristicReranker().rerank("how do habits form through repetition", [
      { id: "off", text: "The weather in spring is mild and pleasant for gardening." },
      { id: "on", text: "Habits form through repetition in a stable context until they become automatic." },
    ]);
    expect(r.find((x) => x.id === "on")!.score).toBeGreaterThan(r.find((x) => x.id === "off")!.score + 0.2);
  });
});

describe("manifest", () => {
  it("does not inherit a reading list or seed corpus", () => { expect(loadManifest().length).toBe(0); });
});
