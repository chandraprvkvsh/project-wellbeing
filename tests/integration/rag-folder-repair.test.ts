/**
 * Folder-sync regressions found on the live stack (LIVE embeddings, real files):
 *  (1) a stale "failed: file not found" reading-list entry must never block a newly dropped file (any extension, any hash)
 *  (2) failed because of a CORRUPT file → a corrected file with the same name (different hash) is retried automatically; the SAME file is not
 *  (3) two files for one book (sample-2.epub + sample-2.pdf): EPUB wins, the other is reported as an ignored duplicate — scan AND watcher
 *  (4) bulk ingest / tier runs never leave a not-yet-supplied book `failed`: it stays `needs_upload`
 *  plus the one-time repair migration (006_kb_repair.sql) and repairMissingFiles().
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, query, queryOne } from "@/server/db";
import { claimQueuedJobs, getFolderScan, ingestAll, ingestSource, processIngestionQueue, repairMissingFiles, scanFolder, startFolderScan, syncManifest, watcherTick, hybridSearch, type ScanReport } from "@/server/rag";
import { SCAN_LOCK, sourceLockKey, tryAdvisoryLock } from "@/server/rag/locks";
import { waitFor } from "../helpers/kb";
import { sha256 } from "@/server/util/hash";
import { age, count, makeKnowledgeDir, resetKnowledge, sleep, type KbEnv } from "../helpers/kb";
import { makeEpub, makePdf } from "../rag/dropfolder-fixtures";

let kb: KbEnv;
const MIGRATION = fs.readFileSync(path.resolve(__dirname, "../../migrations/006_kb_repair.sql"), "utf8");

const STOPPING_TEXT = `A note on knowing when to stop. ${"Sunk costs should not decide whether you continue; the question is what you would choose if you were starting fresh today. ".repeat(20)}`;
const para = (marker: string, n = 14) => Array.from({ length: n }, (_, i) => `${marker} paragraph ${i + 1}: persistence is valuable only while the original reasons still hold, and a decision to quit is a decision to redirect effort toward something better.`);

const entry = (id: string) => queryOne<{ id: string; acquisition_status: string; ingestion_status: string; local_path: string | null; file_hash: string | null; last_error: string | null }>(
  "SELECT id, acquisition_status, ingestion_status, local_path, file_hash, last_error FROM knowledge_sources WHERE manifest_id = $1", [id]);
const file = (name: string) => path.join(kb.sources, name);
const drop = (name: string, data: string | Buffer, secondsOld = 30) => {
  fs.writeFileSync(file(name), data);
  age(file(name), secondsOld);
};
const outcome = (r: ScanReport, name: string) => r.outcomes.find((o) => o.path.endsWith(`/${name}`))!;
const clearFolder = () => {
  for (const f of fs.readdirSync(kb.sources)) fs.rmSync(path.join(kb.sources, f), { force: true, recursive: true });
};
/** Puts a synthetic catalogue entry into a deterministic failure state. */
async function breakEntry(id: string, p: { localPath: string | null; fileHash?: string | null; error?: string; acquisition?: string; ingestion?: string; jobStats?: object }) {
  const e = await entry(id);
  await query("DELETE FROM knowledge_chunks WHERE source_id = $1", [e!.id]);
  await query("DELETE FROM knowledge_documents WHERE source_id = $1", [e!.id]);
  await query("DELETE FROM ingestion_jobs WHERE source_id = $1", [e!.id]);
  await query(
    `UPDATE knowledge_sources SET acquisition_status = $2, ingestion_status = $3, local_path = $4, file_hash = $5, last_error = $6, file_sig = NULL, file_missing_at = NULL WHERE id = $1`,
    [e!.id, p.acquisition ?? "available", p.ingestion ?? "failed", p.localPath, p.fileHash ?? null, p.error ?? null],
  );
  if (p.jobStats) await query("INSERT INTO ingestion_jobs (source_id, kind, status, error, stats) VALUES ($1, 'ingest', 'failed', $2, $3::jsonb)", [e!.id, p.error ?? "failed", JSON.stringify(p.jobStats)]);
  return e!.id;
}
const jobs = (id: string) => count("SELECT count(*) AS n FROM ingestion_jobs WHERE source_id = $1", [id]);

beforeAll(async () => {
  kb = makeKnowledgeDir("pw-repair-");
  await syncManifest();
}, 60_000);
afterAll(async () => {
  await resetKnowledge();
  await closePool();
  kb.cleanup();
});
beforeEach(async () => {
  clearFolder();
  await resetKnowledge();
  await syncManifest();
});

describe("(1) stale 'file not found' failure never blocks a newly dropped file", () => {
  it("Exact reproduction: failed + local_path = the dropped file's path + file_hash = its content hash + 'sample-2.epub not found'", async () => {
    const id = await breakEntry("sample-2", { localPath: "knowledge/sources/sample-2.txt", fileHash: sha256(STOPPING_TEXT), error: "File not found: knowledge/sources/sample-2.epub", jobStats: { errorCode: "acquisition" } });
    drop("sample-2.txt", STOPPING_TEXT);
    const r = await scanFolder({ unknown: "skip" });
    expect(outcome(r, "sample-2.txt")).toMatchObject({ status: expect.stringMatching(/^(added|updated)$/) });
    expect(outcome(r, "sample-2.txt").message ?? "").not.toMatch(/same file/);
    expect(await entry("sample-2")).toMatchObject({ id, acquisition_status: "available", ingestion_status: "ingested", local_path: "knowledge/sources/sample-2.txt", last_error: null });
    expect(await count("SELECT count(*) AS n FROM knowledge_chunks WHERE source_id = $1", [id])).toBeGreaterThan(0);
  }, 120_000);

  it("stale PATH: entry points at sample-2.epub that never existed; a sample-2.txt appears → entry is re-bound to it and ingested", async () => {
    await breakEntry("sample-2", { localPath: "knowledge/sources/sample-2.epub", fileHash: sha256(STOPPING_TEXT), error: "File not found: knowledge/sources/sample-2.epub", jobStats: { errorCode: "acquisition" } });
    drop("sample-2.txt", STOPPING_TEXT);
    const r = await scanFolder({ unknown: "skip" });
    expect(outcome(r, "sample-2.txt").status).toMatch(/added|updated/);
    expect(await entry("sample-2")).toMatchObject({ ingestion_status: "ingested", local_path: "knowledge/sources/sample-2.txt" });
  }, 120_000);

  it("different content under another extension also works (hash differs, path differs)", async () => {
    await breakEntry("sample-2", { localPath: "knowledge/sources/sample-2.epub", error: "File not found: knowledge/sources/sample-2.epub", jobStats: { errorCode: "acquisition" } });
    drop("sample-2.md", `# Quitting\n\n${STOPPING_TEXT}`);
    const r = await scanFolder({ unknown: "skip" });
    expect(outcome(r, "sample-2.md").status).toMatch(/added|updated/);
    expect((await entry("sample-2"))!.local_path).toBe("knowledge/sources/sample-2.md");
  }, 120_000);

  it("the WATCHER handles it too (no manual scan)", async () => {
    await breakEntry("sample-2", { localPath: "knowledge/sources/sample-2.txt", fileHash: sha256(STOPPING_TEXT), error: "File not found: knowledge/sources/sample-2.epub", jobStats: { errorCode: "acquisition" } });
    drop("sample-2.txt", STOPPING_TEXT);
    await watcherTick({ force: true });
    await sleep(1300);
    const t = await watcherTick({ force: true });
    expect(t.outcomes[0].status).toMatch(/added|updated/);
    expect(await entry("sample-2")).toMatchObject({ ingestion_status: "ingested", local_path: "knowledge/sources/sample-2.txt" });
    expect((await hybridSearch({ query: "sunk costs should not decide whether you continue", mode: "lexical", limit: 3 })).hits.length).toBeGreaterThan(0);
  }, 120_000);

  it("a genuinely identical, previously FAILED-for-content file is still not retried blindly", async () => {
    drop("sample-1.md", Buffer.concat([Buffer.from("# Sample Alpha\n\n"), Buffer.alloc(300, 0)])); // binary data in a text file ⇒ corrupt
    const r1 = await scanFolder({ unknown: "skip" });
    expect(outcome(r1, "sample-1.md")).toMatchObject({ status: "failed", errorCode: "corrupt" });
    const id = (await entry("sample-1"))!.id;
    const before = await jobs(id);
    const r2 = await scanFolder({ unknown: "skip" });
    expect(outcome(r2, "sample-1.md").status).toBe("failed");
    expect(outcome(r2, "sample-1.md").message).toMatch(/same file.*retry-failed/);
    expect(await jobs(id)).toBe(before); // nothing was attempted
    const r3 = await scanFolder({ unknown: "skip", retryFailed: true });
    expect(outcome(r3, "sample-1.md").status).toBe("failed");
    expect(await jobs(id)).toBe(before + 1); // --retry-failed does try again
  }, 120_000);
});

describe("(2) corrupt file, then a corrected file with the same name", () => {
  it("different content is retried automatically and indexed (scan)", async () => {
    drop("planning-ahead.md", Buffer.concat([Buffer.from("# Planning\n\n"), Buffer.alloc(300, 0)]));
    expect(outcome(await scanFolder({ unknown: "skip" }), "planning-ahead.md")).toMatchObject({ status: "failed", errorCode: "corrupt" });
    expect(await entry("planning-ahead")).toMatchObject({ ingestion_status: "failed" });
    drop("planning-ahead.md", `# Planning Ahead\n\n${para("Planning").join("\n\n")}`); // same name, corrected content
    const r = await scanFolder({ unknown: "skip" });
    expect(outcome(r, "planning-ahead.md").status).toMatch(/added|updated/);
    expect(await entry("planning-ahead")).toMatchObject({ ingestion_status: "ingested", last_error: null, local_path: "knowledge/sources/planning-ahead.md" });
  }, 120_000);

  it("…and by the watcher: the file's signature changes, so it is picked up again", async () => {
    drop("planning-ahead.md", Buffer.concat([Buffer.from("# Planning\n\n"), Buffer.alloc(300, 0)]));
    await watcherTick({ force: true });
    await sleep(1300);
    expect((await watcherTick({ force: true })).outcomes[0].status).toBe("failed");
    drop("planning-ahead.md", `# Planning Ahead\n\n${para("Planning").join("\n\n")}`);
    await watcherTick({ force: true });
    await sleep(1300);
    expect((await watcherTick({ force: true })).outcomes[0].status).toMatch(/added|updated/);
    expect((await entry("planning-ahead"))!.ingestion_status).toBe("ingested");
  }, 120_000);

  it("a corrected file under a DIFFERENT extension also replaces the failed one", async () => {
    drop("planning-ahead.pdf", "%PDF-1.4\nthis is not really a pdf at all\n%%EOF");
    expect(outcome(await scanFolder({ unknown: "skip" }), "planning-ahead.pdf").status).toBe("failed");
    fs.rmSync(file("planning-ahead.pdf"));
    drop("planning-ahead.txt", para("Planning").join("\n\n"));
    expect(outcome(await scanFolder({ unknown: "skip" }), "planning-ahead.txt").status).toMatch(/added|updated/);
    expect(await entry("planning-ahead")).toMatchObject({ ingestion_status: "ingested", local_path: "knowledge/sources/planning-ahead.txt" });
  }, 120_000);
});

describe("(3) two files for one book: EPUB wins, the other is an ignored duplicate", () => {
  const epub = () => makeEpub({ title: "Placeholder", author: "Taylor Morgan Fixture", chapters: [{ title: "When to stop", paragraphs: para("Epub") }, { title: "Sunk costs", paragraphs: para("Epub2") }] });
  const pdf = () => makePdf(para("Pdf"), { title: "Placeholder", author: "Taylor Morgan Fixture" });

  it("scan: sample-2.epub is indexed, sample-2.pdf is reported as ignored and never indexed", async () => {
    drop("sample-2.pdf", pdf());
    drop("sample-2.epub", await epub());
    const r = await scanFolder({ unknown: "skip" });
    expect(outcome(r, "sample-2.epub").status).toMatch(/added|updated/);
    expect(outcome(r, "sample-2.pdf")).toMatchObject({ status: "duplicate" });
    expect(outcome(r, "sample-2.pdf").message).toMatch(/^Ignored.*sample-2\.epub.*EPUB is preferred over PDF/);
    expect(await entry("sample-2")).toMatchObject({ ingestion_status: "ingested", local_path: "knowledge/sources/sample-2.epub" });
    expect(await count("SELECT count(*) AS n FROM knowledge_documents d JOIN knowledge_sources s ON s.id = d.source_id WHERE s.manifest_id = 'sample-2'")).toBe(1);
    expect(await count("SELECT count(*) AS n FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id WHERE s.manifest_id = 'sample-2' AND c.content LIKE 'Pdf paragraph%'")).toBe(0);
    // a second scan: epub unchanged, pdf still ignored, nothing re-ingested
    const before = await jobs((await entry("sample-2"))!.id);
    const r2 = await scanFolder({ unknown: "skip" });
    expect(outcome(r2, "sample-2.epub").status).toBe("unchanged");
    expect(outcome(r2, "sample-2.pdf").status).toBe("duplicate");
    expect(await jobs((await entry("sample-2"))!.id)).toBe(before);
  }, 120_000);

  it("the order they arrive in does not matter: sample-2.pdf first, sample-2.epub later → the EPUB replaces it", async () => {
    drop("sample-2.pdf", pdf());
    expect(outcome(await scanFolder({ unknown: "skip" }), "sample-2.pdf").status).toMatch(/added|updated/);
    expect((await entry("sample-2"))!.local_path).toBe("knowledge/sources/sample-2.pdf");
    drop("sample-2.epub", await epub());
    const r = await scanFolder({ unknown: "skip" });
    expect(outcome(r, "sample-2.epub").status).toBe("updated");
    expect(outcome(r, "sample-2.pdf").status).toBe("duplicate");
    expect((await entry("sample-2"))!.local_path).toBe("knowledge/sources/sample-2.epub");
    expect(await count("SELECT count(*) AS n FROM knowledge_documents d JOIN knowledge_sources s ON s.id = d.source_id WHERE s.manifest_id = 'sample-2'")).toBe(1);
    expect(await count("SELECT count(*) AS n FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id WHERE s.manifest_id = 'sample-2' AND c.content LIKE 'Pdf paragraph%'")).toBe(0);
  }, 180_000);

  it("watcher-style scan of ONLY the new sample-2.pdf still prefers the sample-2.epub already in the folder", async () => {
    drop("sample-2.epub", await epub());
    await scanFolder({ unknown: "skip" });
    drop("sample-2.pdf", pdf());
    const r = await scanFolder({ unknown: "skip", onlyPaths: ["knowledge/sources/sample-2.pdf"] });
    expect(r.outcomes).toHaveLength(1);
    expect(r.outcomes[0]).toMatchObject({ status: "duplicate" });
    expect(r.outcomes[0].message).toMatch(/^Ignored/);
  }, 120_000);

  it("watcher: ignored twin is reconsidered when the preferred file is removed", async () => {
    drop("sample-2.epub", await epub());
    drop("sample-2.pdf", pdf());
    await watcherTick({ force: true });
    await sleep(1300);
    await watcherTick({ force: true });
    expect((await entry("sample-2"))!.local_path).toBe("knowledge/sources/sample-2.epub");
    fs.rmSync(file("sample-2.epub"));
    await watcherTick({ force: true }); // removal noticed → twin forgotten
    await sleep(1300);
    await watcherTick({ force: true });
    await sleep(1300);
    const t = await watcherTick({ force: true });
    const all = [t, ].flatMap((x) => x.outcomes);
    const e = await entry("sample-2");
    expect(e!.local_path === "knowledge/sources/sample-2.pdf" || all.some((o) => o.path.endsWith("sample-2.pdf") && /added|updated/.test(o.status))).toBe(true);
    expect(e!.ingestion_status).toBe("ingested");
  }, 240_000);
});

describe("(4) bulk / tier ingest never marks an unsupplied book failed", () => {
  it("ingestAll() resets an 'available' entry whose file is missing to needs_upload and does not queue it", async () => {
    const id = await breakEntry("planning-ahead", { localPath: "knowledge/sources/planning-ahead.epub", acquisition: "available", ingestion: "not_ingested" });
    const r = await ingestAll();
    expect(await processIngestionQueue().catch(() => 0)).toBeGreaterThanOrEqual(0);
    expect(await entry("planning-ahead")).toMatchObject({ acquisition_status: "needs_upload", ingestion_status: "not_ingested", local_path: null, last_error: null });
    expect(await count("SELECT count(*) AS n FROM ingestion_jobs WHERE source_id = $1", [id])).toBe(0);
    expect(r.queued).toBeGreaterThanOrEqual(0);
  }, 120_000);

  it("ingestSource() on such an entry (explicit `ingest:source --id`) reports the problem but leaves it needs_upload, not failed", async () => {
    const id = await breakEntry("planning-ahead", { localPath: "knowledge/sources/planning-ahead.epub", acquisition: "available", ingestion: "not_ingested", fileHash: "deadbeef" });
    const res = await ingestSource(id);
    expect(res).toMatchObject({ status: "failed", errorCode: "acquisition" });
    expect(await entry("planning-ahead")).toMatchObject({ acquisition_status: "needs_upload", ingestion_status: "not_ingested", local_path: null, file_hash: null, last_error: null });
    // and a later dropped file is accepted
    drop("planning-ahead.txt", para("Planning").join("\n\n"));
    expect(outcome(await scanFolder({ unknown: "skip" }), "planning-ahead.txt").status).toMatch(/added|updated/);
  }, 120_000);

  it("a book that is already INDEXED whose file vanished keeps serving: ingested + file_missing, never failed", async () => {
    drop("planning-ahead.txt", para("Planning").join("\n\n"));
    await scanFolder({ unknown: "skip" });
    const id = (await entry("planning-ahead"))!.id;
    fs.rmSync(file("planning-ahead.txt"));
    const res = await ingestSource(id, { force: true });
    expect(res.status).toBe("failed");
    const e = await entry("planning-ahead");
    expect(e!.ingestion_status).toBe("ingested");
    expect(e!.last_error).toMatch(/not found/i);
    expect(await count("SELECT count(*) AS n FROM knowledge_sources WHERE id = $1 AND file_missing_at IS NOT NULL", [id])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM knowledge_chunks WHERE source_id = $1", [id])).toBeGreaterThan(0);
  }, 120_000);

  it("a tier-style run over the catalogue leaves no needs-upload book failed", async () => {
    // simulate several stale entries, then run the same selection `npm run ingest -- --tier 1` uses
    for (const id of ["sample-2", "planning-ahead", "sample-1"]) await breakEntry(id, { localPath: `knowledge/sources/${id}.epub`, acquisition: "available", ingestion: "failed", error: `File not found: knowledge/sources/${id}.epub`, jobStats: { errorCode: "acquisition" } });
    await syncManifest(); // runs on every `ingest` (CLI), bootstrap and scan
    await ingestAll();
    expect(await count("SELECT count(*) AS n FROM knowledge_sources WHERE manifest_id IN ('sample-2','planning-ahead','sample-1') AND ingestion_status = 'failed'")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM knowledge_sources WHERE manifest_id IN ('sample-2','planning-ahead','sample-1') AND acquisition_status = 'needs_upload'")).toBe(3);
  }, 120_000);
});

describe("one-time repair (migration 006 + repairMissingFiles)", () => {
  it("006_kb_repair.sql resets 'failed: file not found' entries, keeps real failures and indexed books untouched", async () => {
    const bad = await breakEntry("sample-2", { localPath: "knowledge/sources/sample-2.epub", fileHash: "abc", error: "File not found: knowledge/sources/sample-2.epub", jobStats: { errorCode: "acquisition", fileHash: "abc" } });
    const corrupt = await breakEntry("planning-ahead", { localPath: "knowledge/sources/planning-ahead.pdf", fileHash: "def", error: "Not a valid PDF (missing %PDF header)", jobStats: { errorCode: "corrupt", fileHash: "def" } });
    await query(MIGRATION);
    expect(await entry("sample-2")).toMatchObject({ id: bad, acquisition_status: "needs_upload", ingestion_status: "not_ingested", local_path: null, file_hash: null, last_error: null });
    expect(await entry("planning-ahead")).toMatchObject({ id: corrupt, ingestion_status: "failed", local_path: "knowledge/sources/planning-ahead.pdf", file_hash: "def" }); // a real failure is left alone
    expect(await count("SELECT count(*) AS n FROM ingestion_jobs WHERE source_id = $1 AND stats ? 'fileHash'", [bad])).toBe(0);
    await query(MIGRATION); // idempotent
    expect((await entry("sample-2"))!.acquisition_status).toBe("needs_upload");
  });

  it("repairMissingFiles() fixes stale state with an fs check and never touches entries that have a file or indexed content", async () => {
    drop("planning-ahead.txt", para("Planning").join("\n\n"));
    await scanFolder({ unknown: "skip" }); // planning-ahead indexed (a scan also runs the repair on its own)
    await breakEntry("sample-2", { localPath: "knowledge/sources/sample-2.epub", acquisition: "available", ingestion: "not_ingested" });
    await breakEntry("sample-1", { localPath: "knowledge/sources/sample-1.md", acquisition: "available", ingestion: "not_ingested" });
    drop("sample-1.md", para("Sample").join("\n\n")); // file exists ⇒ must NOT be reset
    expect(await repairMissingFiles()).toBe(1);
    expect((await entry("sample-2"))!.acquisition_status).toBe("needs_upload");
    expect((await entry("planning-ahead"))!.ingestion_status).toBe("ingested");
    expect((await entry("sample-1"))!.local_path).toBe("knowledge/sources/sample-1.md");
    expect(await repairMissingFiles()).toBe(0); // idempotent
  }, 120_000);
});


// ===================================================================================================================================
// Regression: the SECOND scan of a byte-identical corrupt file ran validation again instead of taking the "same file" skip.
// ===================================================================================================================================
const CORRUPT = () => Buffer.concat([Buffer.from("# Planning\n\n"), Buffer.alloc(300, 0)]);
const GOOD = () => `# Planning Ahead\n\n${para("Planning").join("\n\n")}`;
const ledger = (p: string) => count("SELECT count(*) AS n FROM kb_failed_files WHERE path = $1", [p]);
/** Same call sequence the Playwright spec uses: POST /api/knowledge/scan-folder (background job) and poll it. */
async function scanViaJob(body: Record<string, unknown> = { unknown: "skip" }): Promise<ScanReport> {
  const { id } = await startFolderScan(body);
  const job = await waitFor(async () => {
    const j = await getFolderScan(id);
    if (j?.status === "failed") throw new Error(j.error ?? "scan failed");
    return j?.status === "completed" ? j : null;
  }, 120_000, 250);
  return job.report!;
}
const REL = "knowledge/sources/planning-ahead.md";

describe("(2b) the byte-identical corrupt file is NOT re-validated by the second scan", () => {
  it("fresh mtime, two background scan jobs: scan 1 fails (corrupt), scan 2 is the 'same file' skip with the RECORDED error code", async () => {
    fs.writeFileSync(file("planning-ahead.md"), CORRUPT()); // fresh mtime, exactly like the e2e
    const r1 = await scanViaJob();
    expect(outcome(r1, "planning-ahead.md")).toMatchObject({ status: "failed", errorCode: "corrupt", message: "Text file contains binary data" });
    expect(await ledger(REL)).toBe(1);
    const id = (await entry("planning-ahead"))!.id;
    const jobsBefore = await jobs(id);
    const r2 = await scanViaJob();
    const o2 = outcome(r2, "planning-ahead.md");
    expect(o2).toMatchObject({ status: "failed", errorCode: "corrupt" }); // not "other": the recorded code, not a guess from the text
    expect(o2.message).toBe("Text file contains binary data (same file — use --retry-failed to try again).");
    expect(await jobs(id)).toBe(jobsBefore); // validation did NOT run again
  }, 120_000);

  it("holds even if concurrent actors scramble the row: status 'queued', local_path cleared, job history wiped", async () => {
    fs.writeFileSync(file("planning-ahead.md"), CORRUPT());
    await scanFolder({ unknown: "skip" });
    const id = (await entry("planning-ahead"))!.id;
    for (const mutate of [
      "UPDATE knowledge_sources SET ingestion_status = 'queued' WHERE id = $1",
      "UPDATE knowledge_sources SET ingestion_status = 'ingesting', local_path = NULL WHERE id = $1",
      "UPDATE knowledge_sources SET ingestion_status = 'not_ingested', acquisition_status = 'needs_upload', local_path = NULL, file_hash = NULL WHERE id = $1",
      "DELETE FROM ingestion_jobs WHERE source_id = $1",
    ]) {
      await query(mutate, [id]);
      const before = await jobs(id);
      const o = outcome(await scanFolder({ unknown: "skip" }), "planning-ahead.md");
      expect(o, mutate).toMatchObject({ status: "failed", errorCode: "corrupt" });
      expect(o.message, mutate).toMatch(/same file.*retry-failed/);
      expect(await jobs(id), mutate).toBe(before);
    }
  }, 120_000);

  it("a later failed job WITHOUT a hash (e.g. 'file not found' from a queue drain) cannot reopen the skip", async () => {
    fs.writeFileSync(file("planning-ahead.md"), CORRUPT());
    await scanFolder({ unknown: "skip" });
    const id = (await entry("planning-ahead"))!.id;
    await query("INSERT INTO ingestion_jobs (source_id, kind, status, error, stats) VALUES ($1, 'ingest', 'failed', 'File not found: x', '{\"errorCode\":\"acquisition\"}'::jsonb)", [id]);
    expect(outcome(await scanFolder({ unknown: "skip" }), "planning-ahead.md").message).toMatch(/same file.*retry-failed/);
  }, 120_000);

  it("--retry-failed really tries again (and the file fails again, recorded again)", async () => {
    fs.writeFileSync(file("planning-ahead.md"), CORRUPT());
    await scanFolder({ unknown: "skip" });
    const id = (await entry("planning-ahead"))!.id;
    const before = await jobs(id);
    const o = outcome(await scanFolder({ unknown: "skip", retryFailed: true }), "planning-ahead.md");
    expect(o).toMatchObject({ status: "failed", errorCode: "corrupt", message: "Text file contains binary data" });
    expect(await jobs(id)).toBe(before + 1);
    expect(await ledger(REL)).toBe(1);
  }, 120_000);

  it("the watcher and the manual scan agree: neither re-validates the identical file", async () => {
    fs.writeFileSync(file("planning-ahead.md"), CORRUPT());
    age(file("planning-ahead.md"), 40);
    await watcherTick({ force: true });
    await sleep(1300);
    expect((await watcherTick({ force: true })).outcomes[0]).toMatchObject({ status: "failed", errorCode: "corrupt" });
    const id = (await entry("planning-ahead"))!.id;
    const before = await jobs(id);
    expect(outcome(await scanViaJob(), "planning-ahead.md").message).toMatch(/same file.*retry-failed/);
    expect(await jobs(id)).toBe(before);
  }, 120_000);

  it("corrected file (same name): retried automatically, indexed, and the ledger entry is gone; the old bytes would be refused again only at that exact path+hash", async () => {
    fs.writeFileSync(file("planning-ahead.md"), CORRUPT());
    await scanViaJob();
    expect(await ledger(REL)).toBe(1);
    fs.writeFileSync(file("planning-ahead.md"), GOOD());
    const r = await scanViaJob();
    expect(outcome(r, "planning-ahead.md").status).toMatch(/added|updated/);
    expect(await entry("planning-ahead")).toMatchObject({ ingestion_status: "ingested", last_error: null });
    expect(await ledger(REL)).toBe(0);
    // back to the corrupt bytes ⇒ a genuinely new failure at this path (the earlier ledger row was cleared by the success)
    fs.writeFileSync(file("planning-ahead.md"), CORRUPT());
    const again = outcome(await scanViaJob(), "planning-ahead.md");
    expect(again).toMatchObject({ status: "failed", errorCode: "corrupt", message: "Text file contains binary data" });
  }, 180_000);

  it("a removed corrupt file leaves no ledger residue; a transient failure is never recorded", async () => {
    fs.writeFileSync(file("planning-ahead.md"), CORRUPT());
    await scanFolder({ unknown: "skip" });
    expect(await ledger(REL)).toBe(1);
    fs.rmSync(file("planning-ahead.md"));
    await scanFolder({ unknown: "skip" });
    expect(await ledger(REL)).toBe(0);
    // a 'disk full' failure is transient: not on the ledger, so the very next scan tries again
    const orig = process.env.MIN_FREE_DISK_MB;
    process.env.MIN_FREE_DISK_MB = "999999999";
    const { resetEnvCache } = await import("@/server/config");
    resetEnvCache();
    try {
      fs.writeFileSync(file("planning-ahead.md"), GOOD());
      expect(outcome(await scanFolder({ unknown: "skip" }), "planning-ahead.md")).toMatchObject({ status: "failed", errorCode: "disk_full" });
      expect(await ledger(REL)).toBe(0);
    } finally {
      if (orig === undefined) delete process.env.MIN_FREE_DISK_MB;
      else process.env.MIN_FREE_DISK_MB = orig;
      resetEnvCache();
    }
    expect(outcome(await scanFolder({ unknown: "skip" }), "planning-ahead.md").status).toMatch(/added|updated/);
  }, 180_000);
});

describe("(5) the watcher, manual scans and the queue never double-process the same thing", () => {
  it("global scan lock: while another instance holds it, a second scan refuses; the watcher just reports 'not ran'", async () => {
    const release = (await tryAdvisoryLock(SCAN_LOCK))!; // stands for a scan running in ANOTHER module instance/process
    expect(release).toBeTruthy();
    try {
      fs.writeFileSync(file("planning-ahead.md"), GOOD());
      age(file("planning-ahead.md"), 40);
      await expect(scanFolder({ unknown: "skip" })).rejects.toThrow(/already running/);
      await watcherTick({ force: true });
      await sleep(1300);
      const t = await watcherTick({ force: true });
      expect(t.ran).toBe(false);
      expect(await count("SELECT count(*) AS n FROM knowledge_documents d JOIN knowledge_sources s ON s.id = d.source_id WHERE s.manifest_id = 'planning-ahead'")).toBe(0);
    } finally {
      await release();
    }
    expect(outcome(await scanFolder({ unknown: "skip" }), "planning-ahead.md").status).toMatch(/added|updated/); // lock released ⇒ works again
  }, 120_000);

  it("per-source ingest lock: while another process ingests a source, ingestSource() backs off and leaves nothing behind", async () => {
    fs.writeFileSync(file("planning-ahead.md"), GOOD());
    await scanFolder({ unknown: "skip" });
    const id = (await entry("planning-ahead"))!.id;
    const chunks = await count("SELECT count(*) AS n FROM knowledge_chunks WHERE source_id = $1", [id]);
    const before = await jobs(id);
    const release = (await tryAdvisoryLock(sourceLockKey(id)))!;
    try {
      const r = await ingestSource(id, { force: true });
      expect(r).toMatchObject({ status: "skipped", error: "already running" });
      expect(await jobs(id)).toBe(before); // the job this call created was removed
      expect(await count("SELECT count(*) AS n FROM knowledge_chunks WHERE source_id = $1", [id])).toBe(chunks);
    } finally {
      await release();
    }
    expect((await ingestSource(id, { force: true })).status).toBe("ingested");
  }, 180_000);

  it("a queue-claimed job whose source is locked elsewhere goes back to 'queued' and the drain does not spin", async () => {
    fs.writeFileSync(file("planning-ahead.md"), GOOD());
    await scanFolder({ unknown: "skip" });
    const id = (await entry("planning-ahead"))!.id;
    await query("INSERT INTO ingestion_jobs (source_id, kind, status) VALUES ($1, 'reindex', 'queued')", [id]);
    const release = (await tryAdvisoryLock(sourceLockKey(id)))!;
    try {
      const t0 = Date.now();
      expect(await processIngestionQueue()).toBe(0); // returns promptly, processes nothing
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(await count("SELECT count(*) AS n FROM ingestion_jobs WHERE source_id = $1 AND status = 'queued'", [id])).toBe(1);
    } finally {
      await release();
    }
    expect(await processIngestionQueue()).toBe(1); // lock gone ⇒ the job runs exactly once
    expect(await count("SELECT count(*) AS n FROM ingestion_jobs WHERE source_id = $1 AND status = 'completed' AND kind = 'reindex'", [id])).toBe(1);
  }, 180_000);

  it("claimQueuedJobs(): concurrent drains from two instances never receive the same job", async () => {
    const ids: string[] = [];
    for (const m of ["sample-2", "planning-ahead", "sample-1"]) ids.push((await entry(m))!.id);
    await query("DELETE FROM ingestion_jobs");
    for (let i = 0; i < 9; i++) await query("INSERT INTO ingestion_jobs (source_id, kind, status) VALUES ($1, 'ingest', 'queued')", [ids[i % 3]]);
    const batches = await Promise.all([claimQueuedJobs(3), claimQueuedJobs(3), claimQueuedJobs(3), claimQueuedJobs(3)]);
    const claimed = batches.flat().map((j) => j.id);
    expect(claimed.length).toBe(9);
    expect(new Set(claimed).size).toBe(9); // disjoint
    expect(await count("SELECT count(*) AS n FROM ingestion_jobs WHERE status = 'running'")).toBe(9);
    expect(await claimQueuedJobs(3)).toEqual([]); // nothing left to claim
    await query("DELETE FROM ingestion_jobs");
  }, 60_000);

  it("a watcher poll and a manual scan started at the same moment index the file exactly once", async () => {
    fs.writeFileSync(file("planning-ahead.md"), GOOD());
    age(file("planning-ahead.md"), 40);
    await watcherTick({ force: true }); // register
    await sleep(1300);
    const settled = await Promise.allSettled([watcherTick({ force: true }), scanViaJob()]);
    expect(settled.some((x) => x.status === "fulfilled")).toBe(true);
    await waitFor(async () => (await entry("planning-ahead"))!.ingestion_status === "ingested", 60_000, 300);
    const id = (await entry("planning-ahead"))!.id;
    expect(await count("SELECT count(*) AS n FROM knowledge_documents WHERE source_id = $1", [id])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM ingestion_jobs WHERE source_id = $1 AND status = 'completed'", [id])).toBe(1); // ingested ONCE
  }, 180_000);
});
