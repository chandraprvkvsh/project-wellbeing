/**
 * Live knowledge updates: the folder watcher on a REAL temp folder with LIVE embeddings.
 * add → indexed · change → replaced (stable ids, reused vectors, version bump) · rename → same source · remove → marked missing, index kept
 * · half-copied file waits · dotfiles/temp files ignored · pause/resume · searchable end-to-end.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, query, queryOne, queryRows } from "@/server/db";
import { hybridSearch, scanNow, setWatcherPaused, syncManifest, watcherDetails, watcherStatus, watcherTick } from "@/server/rag";
import { age, count, makeKnowledgeDir, resetKnowledge, sleep, type KbEnv } from "../helpers/kb";
import { CONTROL, HABITS, MONEY } from "../rag/fixtures";

// ~5 chunks of distinct synthetic text
const BOOK = `${HABITS}\n\n${CONTROL}`;

let kb: KbEnv;
const file = (name: string) => path.join(kb.sources, name);
const write = (name: string, text: string) => {
  fs.writeFileSync(file(name), text);
  age(file(name));
};
/** Two polls ~1.2 s apart: the first registers the file, the second sees it stable. */
async function settle() {
  await watcherTick({ force: true });
  await sleep(1300);
  return watcherTick({ force: true });
}
const ownCount = () => count("SELECT count(*) AS n FROM knowledge_sources WHERE manifest_id IS NULL AND local_path LIKE 'knowledge/sources/%'");
const sourceFor = (rel: string) => queryOne<{ id: string; title: string; ingestion_status: string; file_missing_at: Date | null; visibility: string }>("SELECT id, title, ingestion_status, file_missing_at, visibility FROM knowledge_sources WHERE local_path = $1", [`knowledge/sources/${rel}`]);

beforeAll(async () => {
  kb = makeKnowledgeDir("pw-watch-");
  await syncManifest();
  await resetKnowledge();
}, 60_000);
afterAll(async () => {
  await resetKnowledge();
  await closePool();
  kb.cleanup();
});

describe("folder watcher (live)", () => {
  it("status contract: enabled / folder / lastScanAt / pending / lastError", async () => {
    const s = await watcherStatus();
    expect(s).toEqual({ enabled: true, folder: "knowledge/sources", lastScanAt: null, pending: 0, lastError: null });
  });

  it("a new file is registered, waits for the debounce, then is indexed and searchable", async () => {
    write("habits-guide.md", BOOK);
    const first = await watcherTick({ force: true });
    expect(first.scanned).toBe(0);
    expect(first.pending).toBe(1);
    expect(await sourceFor("habits-guide.md")).toBeNull(); // not touched while it might still be changing
    await sleep(1300);
    const second = await watcherTick({ force: true });
    expect(second.scanned).toBe(1);
    expect(second.outcomes[0].status).toBe("added");
    const src = await sourceFor("habits-guide.md");
    expect(src).toMatchObject({ ingestion_status: "ingested", visibility: "USER_PRIVATE" });
    expect(await count("SELECT count(*) AS n FROM knowledge_chunks WHERE source_id = $1", [src!.id])).toBeGreaterThanOrEqual(3);
    const found = await hybridSearch({ query: "how long does it take for a habit to become automatic", mode: "hybrid", limit: 5 });
    expect(found.hits[0].sourceId).toBe(src!.id);
    const st = await watcherStatus();
    expect(st.lastScanAt).not.toBeNull();
    const details = await watcherDetails();
    expect(details.events.some((e) => e.kind === "added" && e.path === "knowledge/sources/habits-guide.md")).toBe(true);
  }, 90_000);

  it("an unchanged folder is a cheap no-op (no re-hash, no re-ingest)", async () => {
    const r = await settle();
    expect(r.scanned).toBe(0);
    expect(await ownCount()).toBe(1);
  }, 30_000);

  it("a changed file is replaced atomically: version bump, unchanged passages keep their ids and vectors", async () => {
    const src = (await sourceFor("habits-guide.md"))!;
    const before = await queryRows<{ id: string; content_hash: string; created_at: Date }>("SELECT c.id, c.content_hash, e.created_at FROM knowledge_chunks c JOIN embeddings e ON e.owner_id = c.id WHERE c.source_id = $1 ORDER BY c.chunk_index", [src.id]);
    expect((await queryOne<{ v: number }>("SELECT max(version) v FROM knowledge_documents WHERE source_id = $1", [src.id]))!.v).toBe(1);
    write("habits-guide.md", BOOK + "\n\nCHAPTER III. Travel\n\nWhen routines are disrupted by travel, the cue disappears. Pick a portable cue — a morning coffee, a hotel key card — and shrink the habit to its two-minute version until the old context returns. The portable-cue rule is the one new idea in this appendix.");
    const r = await settle();
    expect(r.outcomes[0].status).toBe("updated");
    const after = await queryRows<{ id: string; content_hash: string; created_at: Date }>("SELECT c.id, c.content_hash, e.created_at FROM knowledge_chunks c JOIN embeddings e ON e.owner_id = c.id WHERE c.source_id = $1 ORDER BY c.chunk_index", [src.id]);
    expect(after.length).toBeGreaterThan(before.length - 1);
    const beforeIds = new Set(before.map((b) => b.id));
    const kept = after.filter((a) => beforeIds.has(a.id));
    expect(kept.length).toBeGreaterThanOrEqual(2); // citations to unchanged passages still resolve
    // …and their vectors were NOT re-created (same created_at) ⇒ no re-embedding cost for unchanged text
    for (const k of kept) expect(new Date(k.created_at).getTime()).toBe(new Date(before.find((b) => b.id === k.id)!.created_at).getTime());
    expect((await queryOne<{ v: number }>("SELECT max(version) v FROM knowledge_documents WHERE source_id = $1", [src.id]))!.v).toBe(2);
    expect(await count("SELECT count(*) AS n FROM knowledge_documents WHERE source_id = $1", [src.id])).toBe(1);
    const found = await hybridSearch({ query: "portable cue hotel key card travel", mode: "hybrid", limit: 3 });
    expect(found.hits[0].content).toMatch(/portable cue/i);
    expect(await count("SELECT count(*) AS n FROM embeddings e WHERE e.owner_type = 'knowledge_chunk' AND NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.id = e.owner_id)")).toBe(0); // no orphan vectors
  }, 120_000);

  it("a renamed file stays the same source (content hash) and is logged as renamed", async () => {
    const src = (await sourceFor("habits-guide.md"))!;
    fs.renameSync(file("habits-guide.md"), file("habit-formation-notes.md"));
    await settle();
    const moved = await sourceFor("habit-formation-notes.md");
    expect(moved?.id).toBe(src.id);
    expect(await ownCount()).toBe(1);
    expect(moved!.file_missing_at).toBeNull();
    const ev = (await watcherDetails(50)).events;
    expect(ev.some((e) => e.kind === "renamed")).toBe(true);
  }, 90_000);

  it("a removed file is marked missing but the index is KEPT and still searchable; it clears when the file returns", async () => {
    const src = (await sourceFor("habit-formation-notes.md"))!;
    const text = fs.readFileSync(file("habit-formation-notes.md"), "utf8");
    fs.rmSync(file("habit-formation-notes.md"));
    await watcherTick({ force: true });
    const gone = await sourceFor("habit-formation-notes.md");
    expect(gone!.file_missing_at).not.toBeNull();
    expect(gone!.ingestion_status).toBe("ingested");
    expect(await count("SELECT count(*) AS n FROM knowledge_chunks WHERE source_id = $1", [src.id])).toBeGreaterThan(0);
    expect((await hybridSearch({ query: "habit automatic cue routine", mode: "lexical", limit: 3 })).hits.length).toBeGreaterThan(0);
    expect((await watcherDetails(50)).events.some((e) => e.kind === "removed")).toBe(true);
    write("habit-formation-notes.md", text); // it comes back
    await settle();
    expect((await sourceFor("habit-formation-notes.md"))!.file_missing_at).toBeNull();
  }, 90_000);

  it("a half-copied file is not indexed until it stops growing", async () => {
    const full = CONTROL;
    const half = full.slice(0, Math.floor(full.length / 2));
    fs.writeFileSync(file("control.txt"), half);
    await watcherTick({ force: true });
    await sleep(600);
    fs.appendFileSync(file("control.txt"), full.slice(half.length, half.length + 200)); // still being written
    await watcherTick({ force: true });
    await sleep(600);
    fs.appendFileSync(file("control.txt"), full.slice(half.length + 200));
    const mid = await watcherTick({ force: true });
    expect(mid.scanned).toBe(0);
    expect(await sourceFor("control.txt")).toBeNull();
    age(file("control.txt")); // changes the mtime ⇒ the watcher must see it settle again
    await watcherTick({ force: true });
    await sleep(1300);
    const done = await watcherTick({ force: true });
    expect(done.scanned).toBe(1);
    const src = (await sourceFor("control.txt"))!;
    // the indexed text is the COMPLETE file, not the half
    const text = (await queryRows<{ content: string }>("SELECT content FROM knowledge_chunks WHERE source_id = $1", [src.id])).map((r) => r.content).join(" ");
    expect(text).toMatch(/rehearse the obstacles/i);
  }, 90_000);

  it("ignores dotfiles, temp/partial-download files, README and unsupported ebooks (reported, not indexed)", async () => {
    fs.writeFileSync(file(".hidden.md"), MONEY);
    fs.writeFileSync(file("download.crdownload"), MONEY);
    fs.writeFileSync(file("book.pdf.part"), MONEY);
    fs.writeFileSync(file("README.md"), "# ignore me\n\nnot a book".repeat(20));
    fs.writeFileSync(file("kindle.azw3"), "BOOKMOBI");
    for (const f of [".hidden.md", "download.crdownload", "book.pdf.part", "README.md", "kindle.azw3"]) age(file(f));
    const r = await settle();
    for (const f of [".hidden.md", "download.crdownload", "book.pdf.part", "README.md"]) expect(await sourceFor(f)).toBeNull();
    expect(r.outcomes.every((o) => !/hidden|crdownload|\.part|README/.test(o.path))).toBe(true);
    expect((await watcherDetails(50)).events.some((e) => e.kind === "failed" && /azw3/.test(e.path ?? ""))).toBe(true); // unsupported format is surfaced
  }, 60_000);

  it("pause/resume changes the status contract; Scan now works while paused", async () => {
    await setWatcherPaused(true);
    expect((await watcherStatus()).enabled).toBe(false);
    expect((await watcherDetails()).paused).toBe(true);
    write("money.md", MONEY);
    await watcherTick({ force: true });
    await sleep(1300);
    const r = await scanNow(); // explicit user action ignores the pause
    expect(r.scanned).toBe(1);
    await setWatcherPaused(false);
    expect((await watcherStatus()).enabled).toBe(true);
    expect((await watcherDetails(50)).events.some((e) => /paused/i.test(e.message ?? ""))).toBe(true);
  }, 60_000);

  it("a failing file is reported once, not retried every poll, and retried when it changes", async () => {
    fs.writeFileSync(file("broken.pdf"), "%PDF-1.4\nthis is not really a pdf at all\n%%EOF");
    age(file("broken.pdf"));
    const r1 = await settle();
    expect(r1.outcomes[0].status).toBe("failed");
    const failedEvents = () => query("SELECT count(*) AS n FROM kb_watch_events WHERE kind = 'failed' AND path LIKE '%broken.pdf'").then((x) => Number(x.rows[0].n));
    expect(await failedEvents()).toBe(1);
    await settle();
    await settle();
    expect(await failedEvents()).toBe(1);
    fs.writeFileSync(file("broken.pdf"), "%PDF-1.4\nstill not a pdf but different bytes\n%%EOF");
    age(file("broken.pdf"));
    await settle();
    expect(await failedEvents()).toBe(2);
  }, 90_000);

  it("works with an EMPTY folder and when the folder disappears (never throws)", async () => {
    fs.rmSync(kb.sources, { recursive: true, force: true });
    await expect(watcherTick({ force: true })).resolves.toMatchObject({ ran: true, scanned: 0 });
    fs.mkdirSync(kb.sources, { recursive: true });
    await expect(watcherTick({ force: true })).resolves.toMatchObject({ ran: true });
  }, 30_000);
});
