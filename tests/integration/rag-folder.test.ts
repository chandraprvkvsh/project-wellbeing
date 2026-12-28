/**
 * End-to-end test of the drop-folder flow with REAL files in many formats and LIVE embeddings:
 *   drop files into knowledge/sources → scan → matched to the reading list → parsed (chapters!) → chunked → embedded → searchable;
 *   idempotent re-runs, renames, changed files, duplicates, ambiguity, DRM/scanned/corrupt/unsupported reporting, checklist, API routes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetEnvCache } from "@/server/config";
import { closePool, query, queryOne, queryRows } from "@/server/db";
import { buildChecklist, scanFolder, writeChecklistFiles, hybridSearch, type FileOutcome, type ScanReport } from "@/server/rag";
import { GET as getChecklist } from "@/app/api/knowledge/checklist/route";
import { GET as getScan, POST as postScan } from "@/app/api/knowledge/scan-folder/route";
import { POST as upload } from "@/app/api/knowledge/upload/route";
import { groups, html, makeDocx, makeEpub, makePdf, fixtureParagraphs } from "../rag/dropfolder-fixtures";

const TEST_MANIFEST = path.resolve(__dirname, "../rag/synthetic-manifest.json");
const url = (p: string) => `http://localhost:3000${p}`;

let root: string; // <tmp>/repo
let sources: string;
let knowledge: string;
const scan1: { report?: ScanReport } = {};

const find = (r: ScanReport, name: string): FileOutcome => {
  const o = r.outcomes.find((x) => x.path.endsWith(`/${name}`) || x.path === name);
  if (!o) throw new Error(`no outcome for ${name}; have: ${r.outcomes.map((x) => x.path).join(", ")}`);
  return o;
};

const sourceCount = async () => Number((await queryOne<{ n: string }>("SELECT count(*) AS n FROM knowledge_sources"))!.n);
const docCount = async () => Number((await queryOne<{ n: string }>("SELECT count(*) AS n FROM knowledge_documents"))!.n);

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pw-dropfolder-"));
  knowledge = path.join(root, "knowledge");
  sources = path.join(knowledge, "sources");
  fs.mkdirSync(path.join(sources, "ignored"), { recursive: true });
  fs.copyFileSync(TEST_MANIFEST, path.join(knowledge, "manifest.yaml"));
  process.env.KNOWLEDGE_DIR = knowledge;
  resetEnvCache();
  await query("DELETE FROM embeddings WHERE owner_type = 'knowledge_chunk'");
  await query("DELETE FROM folder_scans");
  await query("DELETE FROM knowledge_sources");

  const w = (name: string, data: string | Buffer) => fs.writeFileSync(path.join(sources, name), data);
  // 1. exact id → .txt
  w("plain-guide-to-planning.txt", (await fixtureParagraphs("plain-guide-to-planning", 30_000)).join("\n\n"));
  // 2. the same Fieldguide text twice (duplicate by content)
  const ench = (await fixtureParagraphs("sample-guide", 40_000)).join("\n\n");
  w("sample-guide.txt", ench);
  w("sample-guide-copy.txt", ench);
  // 3. EPUB with a nested TOC, cover, copyright page; name normalises to the catalogue id
  const med = groups(await fixtureParagraphs("sample-notes-morgan-demoson", 40_000), 3);
  w("Sample Notes - Morgan Demoson (retail).epub", await makeEpub({ title: "Sample Notes", author: "Morgan Demoson", date: "2002-01-01", chapters: med.map((g, i) => ({ title: ["First Section", "Second Section", "Third Section"][i], paragraphs: g })) }));
  // 4. DOCX with heading styles; fuzzy name
  const poet = groups(await fixtureParagraphs("almanac-marlow", 40_000), 2);
  w("The Almanac of Marlow - Translator.docx", await makeDocx(poet.flatMap((g, i) => [{ style: "Heading1" as const, text: ["On Tragedy", "On Plot"][i] }, ...g.map((t) => ({ text: t }))])));
  // 5. PDF with bookmarks whose file name says nothing; the PDF's own Title identifies it
  const wal = await fixtureParagraphs("manual-sample", 42_000);
  w("scan0042.pdf", makePdf(wal, { title: "Sample Manual, and Notes on Field Observation", author: "Sam Specimenson", bookmarks: [{ title: "Chapter One: Station Planning", page: 1 }, { title: "Chapter Two: Field Visit", page: 6 }] }));
  // 6/7. not on the reading list → private documents
  w("my-journal.md", "# Work plan\n\nToday I outlined the goals for the next quarter.\n\n## Risks\n\nThe schedule depends on two deliverables. I want to confirm the dependencies early and review the plan again each week.\n\n## Principles\n\nProtect mornings for deep work. Say no to anything that is not part of the plan. Review decisions every Friday and write down what I would do differently.\n".repeat(4));
  w("quarterly-planning-notes.html", html("Quarterly notes", (await fixtureParagraphs("sample-guide", 6_000)).slice(0, 6)));
  // 8. ambiguous name
  w("Mockley Memos.txt", "A short note about Mockley's memos. ".repeat(40));
  // 9. failure modes
  w("drm-protected.epub", await makeEpub({ title: "Locked Book", author: "Nobody", drm: true, chapters: [{ title: "Chapter 1", paragraphs: ["Some protected text that must never be extracted from a DRM-protected file. ".repeat(10)] }] }));
  w("adobe-drm.pdf", makePdf(["Protected content that must not be read. ".repeat(30)], { adobeDrm: true }));
  w("scanned-notes.pdf", makePdf([], { noText: true, title: "Scanned notes" }));
  w("broken.pdf", "%PDF-1.4\nthis is not really a pdf at all\n%%EOF");
  w("old-ebook.mobi", Buffer.from("BOOKMOBI-not-supported"));
  // 10. must be ignored
  w("README.md", "# readme\n\nShould never be ingested.");
  fs.writeFileSync(path.join(sources, "ignored", "skip-me.txt"), "ignored by .ingestignore ".repeat(50));
  fs.writeFileSync(path.join(sources, ".ingestignore"), "ignored/\n");
}, 120_000);

afterAll(async () => {
  await query("DELETE FROM embeddings WHERE owner_type = 'knowledge_chunk'");
  await query("DELETE FROM knowledge_sources");
  await closePool();
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.KNOWLEDGE_DIR;
  resetEnvCache();
});

describe("drop folder → vector DB", () => {
  it("dry run plans without changing anything", async () => {
    const r = await scanFolder({ dryRun: true });
    expect(r.dryRun).toBe(true);
    expect(r.outcomes.some((o) => o.path.endsWith("README.md") || o.path.includes("ignored/"))).toBe(false);
    expect(await docCount()).toBe(0);
    expect(find(r, "plain-guide-to-planning.txt").status).toBe("added");
  }, 120_000);

  it("scans, matches, parses and indexes the folder (LIVE embeddings)", async () => {
    const progress: number[] = [];
    const r = await scanFolder({ onProgress: (p) => progress.push(p.done) });
    scan1.report = r;
    expect(progress.length).toBeGreaterThan(2);
    expect(r.outcomes.some((o) => /README|skip-me/.test(o.path))).toBe(false); // ignored files never show up

    // exact id
    const f = find(r, "plain-guide-to-planning.txt");
    expect(f).toMatchObject({ status: "added", matchedBy: "id" });
    expect(f.chunks).toBeGreaterThan(5);

    // the duplicate pair: one ingested, one reported as the same content
    const pair = [find(r, "sample-guide.txt"), find(r, "sample-guide-copy.txt")];
    expect(pair.map((o) => o.status).sort()).toEqual(["added", "duplicate"]);
    expect(pair.find((o) => o.status === "duplicate")!.message).toMatch(/identical|same content/i);

    // EPUB: matched via normalised name; TOC supplies chapters; cover/copyright/toc pages are not indexed
    const epub = find(r, "Sample Notes - Morgan Demoson (retail).epub");
    expect(epub).toMatchObject({ status: "added", matchedBy: "id" });
    const epubChunks = await queryRows<{ chapter: string | null; content: string }>("SELECT chapter, content FROM knowledge_chunks WHERE source_id = $1", [epub.sourceId]);
    expect(epubChunks.length).toBeGreaterThan(5);
    expect(new Set(epubChunks.map((c) => c.chapter))).toEqual(expect.objectContaining(new Set(["First Section", "Second Section", "Third Section"])));
    expect(epubChunks.some((c) => /COPYRIGHT-PAGE-MARKER|COVER-PAGE-MARKER/.test(c.content))).toBe(false);

    // DOCX: fuzzy-matched; headings become chapters
    const docx = find(r, "The Almanac of Marlow - Translator.docx");
    expect(docx).toMatchObject({ status: "added", matchedBy: "fuzzy" });
    expect(docx.title).toMatch(/Almanac/);
    const docxChapters = (await queryRows<{ chapter: string | null }>("SELECT DISTINCT chapter FROM knowledge_chunks WHERE source_id = $1", [docx.sourceId])).map((x) => x.chapter);
    expect(docxChapters).toEqual(expect.arrayContaining(["On Tragedy"]));

    // PDF: identified by its own metadata; PDF bookmarks become chapters
    const pdf = find(r, "scan0042.pdf");
    expect(pdf).toMatchObject({ status: "added", matchedBy: "metadata" });
    const pdfChapters = (await queryRows<{ chapter: string | null }>("SELECT DISTINCT chapter FROM knowledge_chunks WHERE source_id = $1", [pdf.sourceId])).map((x) => x.chapter);
    expect(pdfChapters).toEqual(expect.arrayContaining(["Chapter One: Station Planning", "Chapter Two: Field Visit"]));

    // not on the list → private documents; HTML boilerplate and scripts never indexed
    for (const name of ["my-journal.md", "quarterly-planning-notes.html"]) {
      const o = find(r, name);
      expect(o.status).toBe("added");
      const src = await queryOne<{ visibility: string; source_type: string }>("SELECT visibility, source_type FROM knowledge_sources WHERE id = $1", [o.sourceId]);
      expect(src).toMatchObject({ visibility: "USER_PRIVATE", source_type: "personal_document" });
    }
    const htmlChunks = await queryRows<{ content: string }>("SELECT content FROM knowledge_chunks WHERE source_id = $1", [find(r, "quarterly-planning-notes.html").sourceId]);
    expect(htmlChunks.map((c) => c.content).join(" ")).not.toMatch(/SCRIPT-CONTENT-MARKER|NAV-MARKER|FOOTER-MARKER/);

    // ambiguity is reported, never guessed
    const amb = find(r, "Mockley Memos.txt");
    expect(amb.status).toBe("ambiguous");
    expect(amb.candidates!.map((c) => c.id)).toEqual(expect.arrayContaining(["memos-travel"]));
    expect(await queryOne("SELECT 1 FROM knowledge_documents d JOIN knowledge_sources s ON s.id = d.source_id WHERE s.local_path LIKE '%Mockley Memos%'")).toBeNull();

    // failure modes carry a stable reason code and a human message; DRM is refused, never bypassed
    const drmEpub = find(r, "drm-protected.epub");
    expect(drmEpub).toMatchObject({ status: "failed", errorCode: "drm" });
    expect(drmEpub.message).toMatch(/DRM-protected: supply a DRM-free copy/);
    expect(find(r, "adobe-drm.pdf")).toMatchObject({ status: "failed", errorCode: "drm" });
    expect(find(r, "scanned-notes.pdf")).toMatchObject({ status: "failed", errorCode: "scanned_pdf" });
    expect(find(r, "scanned-notes.pdf").message).toMatch(/scanned|OCR/i);
    expect(find(r, "broken.pdf")).toMatchObject({ status: "failed", errorCode: "corrupt" });
    expect(find(r, "old-ebook.mobi")).toMatchObject({ status: "unsupported", errorCode: "unsupported_format" });
    expect(await queryOne("SELECT 1 FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id WHERE s.local_path LIKE '%drm-protected%' OR s.local_path LIKE '%adobe-drm%'")).toBeNull();

    // every ingested chunk has a vector
    const counts = await queryOne<{ chunks: string; embedded: string }>(
      "SELECT count(*) AS chunks, count(e.id) AS embedded FROM knowledge_chunks c LEFT JOIN embeddings e ON e.owner_type='knowledge_chunk' AND e.owner_id=c.id",
    );
    expect(Number(counts!.chunks)).toBeGreaterThan(80);
    expect(counts!.embedded).toBe(counts!.chunks);
    expect(r.counts.added).toBe(7);
    expect(r.stillMissing).toBeGreaterThan(0);
  }, 600_000);

  it("the indexed files are retrievable with correct citation metadata", async () => {
    const { hits } = await hybridSearch({ query: "manual-sample field observation team notebook", limit: 6 });
    expect(hits[0].title).toMatch(/Sample Manual/i);
    expect(hits.slice(0, 4).some((h) => h.chapter === "Chapter One: Station Planning" || h.chapter === "Chapter Two: Field Visit")).toBe(true);
    const observations = await hybridSearch({ query: "sample-notes-morgan-demoson station measurement notebook", limit: 6 });
    expect(observations.hits.length).toBeGreaterThan(0);
  }, 120_000);

  it("re-running is idempotent: nothing is re-ingested, failures are remembered (not retried blindly)", async () => {
    const docsBefore = await docCount();
    const sourcesBefore = await sourceCount();
    const r = await scanFolder();
    expect(await docCount()).toBe(docsBefore);
    expect(await sourceCount()).toBe(sourcesBefore);
    expect(r.counts.added ?? 0).toBe(0);
    expect(r.counts.unchanged).toBeGreaterThanOrEqual(6);
    expect(find(r, "broken.pdf")).toMatchObject({ status: "failed" });
    expect(find(r, "broken.pdf").message).toMatch(/retry-failed/);
  }, 180_000);

  it("a renamed file is recognised by content (no duplicate source, location updated)", async () => {
    const before = await sourceCount();
    fs.renameSync(path.join(sources, "my-journal.md"), path.join(sources, "journal-renamed.md"));
    const r = await scanFolder();
    expect(find(r, "journal-renamed.md")).toMatchObject({ status: "unchanged" });
    expect(find(r, "journal-renamed.md").message).toMatch(/moved|renamed/i);
    expect(await sourceCount()).toBe(before);
    expect((await queryOne<{ local_path: string }>("SELECT local_path FROM knowledge_sources WHERE title ILIKE '%journal%' OR local_path LIKE '%journal-renamed%' LIMIT 1"))!.local_path).toContain("journal-renamed.md");
  }, 180_000);

  it("a changed file replaces its old version (updated, still one document)", async () => {
    const p = path.join(sources, "plain-guide-to-planning.txt");
    fs.appendFileSync(p, "\n\nAn added closing reflection on frugality and patience that was not in the first version of this file, to force a re-index of the changed content. ".repeat(6));
    const r = await scanFolder();
    expect(find(r, "plain-guide-to-planning.txt")).toMatchObject({ status: "updated" });
    const src = await queryOne<{ id: string }>("SELECT id FROM knowledge_sources WHERE manifest_id = 'plain-guide-to-planning'");
    expect(Number((await queryOne<{ n: string }>("SELECT count(*) AS n FROM knowledge_documents WHERE source_id = $1", [src!.id]))!.n)).toBe(1);
    const orphan = await queryOne("SELECT 1 FROM embeddings e WHERE e.owner_type='knowledge_chunk' AND NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.id = e.owner_id)");
    expect(orphan).toBeNull();
  }, 180_000);

  it("--accept-fuzzy ingests the best candidate of an ambiguous name; --unknown skip leaves strangers alone", async () => {
    fs.writeFileSync(path.join(sources, "totally-unrelated-file.txt"), "Some stranger text about gardening and soil. ".repeat(60));
    const skipped = await scanFolder({ unknown: "skip", dryRun: true });
    expect(find(skipped, "totally-unrelated-file.txt")).toMatchObject({ status: "skipped" });
    const r = await scanFolder({ acceptFuzzy: true, unknown: "skip" });
    expect(["added", "failed"]).toContain(find(r, "Mockley Memos.txt").status); // took the top candidate (content is a stub, so it may be flagged by quality checks)
  }, 180_000);

  it("the checklist reflects reality and writes CHECKLIST.md / .csv", async () => {
    const { summary, rows } = await buildChecklist();
    expect(summary.total).toBe(15);
    expect(rows.find((x) => x.id === "manual-sample")!.status).toBe("ingested");
    expect(rows.find((x) => x.id === "sample-1")).toMatchObject({ status: "missing", route: "supply", expectedFilename: "sample-1.epub" });
    expect(summary.missing).toBeGreaterThan(0);
    expect(summary.byTier.find((t) => t.tier === 1)!.total).toBe(15);
    const { md, csv } = await writeChecklistFiles(knowledge);
    expect(fs.readFileSync(md, "utf8")).toMatch(/Still to acquire/);
    expect(fs.readFileSync(md, "utf8")).toContain("sample-1.epub");
    expect(fs.readFileSync(csv, "utf8").split("\n").length).toBe(16);
  }, 60_000);
});

describe("API: scan-folder, checklist, upload attached to a reading-list entry", () => {
  it("GET /checklist filters by tier/status", async () => {
    const res = await getChecklist(new NextRequest(url("/api/knowledge/checklist?tier=1&status=missing")));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.rows.length).toBe(15);
    expect(body.rows.every((r: { tier: number; status: string }) => r.tier === 1 && r.status === "missing")).toBe(true);
    expect(body.summary.byTier).toHaveLength(3);
  });

  it("POST /scan-folder starts a background scan; GET polls it to completion with a report", async () => {
    const start = await postScan(new NextRequest(url("/api/knowledge/scan-folder"), { method: "POST", body: JSON.stringify({ unknown: "skip" }) }));
    expect(start.status).toBe(200);
    const { id } = await start.json();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    let scan: { status: string; report: { counts: Record<string, number> } | null } | null = null;
    for (let i = 0; i < 240; i++) {
      scan = (await (await getScan(new NextRequest(url(`/api/knowledge/scan-folder?id=${id}`)))).json()).scan;
      if (scan && scan.status !== "running") break;
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(scan!.status).toBe("completed");
    expect(scan!.report!.counts.unchanged).toBeGreaterThan(3);
    const latest = (await (await getScan(new NextRequest(url("/api/knowledge/scan-folder")))).json()).scan;
    expect(latest.id).toBe(id);
    expect((await getScan(new NextRequest(url("/api/knowledge/scan-folder?id=00000000-0000-0000-0000-000000000000")))).status).toBe(404);
  }, 180_000);

  it("POST /upload with sourceId attaches the file to the catalogue entry, stores it as knowledge/sources/<id>.<ext> and indexes it", async () => {
    const src = await queryOne<{ id: string }>("SELECT id FROM knowledge_sources WHERE manifest_id = 'small-samples'");
    const text = (await fixtureParagraphs("plain-guide-to-planning", 12_000)).join("\n\n");
    const form = new FormData();
    form.set("file", new File([text], "anything-i-called-it.txt", { type: "text/plain" }));
    form.set("sourceId", src!.id);
    const res = await upload(new NextRequest(url("/api/knowledge/upload"), { method: "POST", body: form }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.storedAt).toBe("knowledge/sources/small-samples.txt");
    expect(body.source).toMatchObject({ id: src!.id, acquisitionStatus: "available" });
    expect(fs.existsSync(path.join(sources, "small-samples.txt"))).toBe(true);
    for (let i = 0; i < 180; i++) {
      const j = await queryOne<{ status: string }>("SELECT status FROM ingestion_jobs WHERE id = $1", [body.jobId]);
      if (j && ["completed", "failed", "retry"].includes(j.status)) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    expect((await queryOne<{ ingestion_status: string }>("SELECT ingestion_status FROM knowledge_sources WHERE id = $1", [src!.id]))!.ingestion_status).toBe("ingested");
    const row = (await buildChecklist()).rows.find((x) => x.id === "small-samples")!;
    expect(row.status).toBe("ingested");
  }, 180_000);

  it("upload still rejects wrong content / unknown source ids", async () => {
    const form = new FormData();
    form.set("file", new File(["MZ not a pdf"], "x.pdf", { type: "application/pdf" }));
    form.set("sourceId", "00000000-0000-0000-0000-000000000000");
    const res = await upload(new NextRequest(url("/api/knowledge/upload"), { method: "POST", body: form }));
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});
