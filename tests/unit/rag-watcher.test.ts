import { describe, expect, it } from "vitest";
import { FileTracker, fileSig, type FileStat } from "@/server/rag/watcher";

const f = (rel: string, size: number, mtimeMs: number): FileStat => ({ rel, size, mtimeMs });
const D = 3000;

describe("FileTracker (watcher state machine, fake clock)", () => {
  it("waits for a new file to stop changing before it is ready", () => {
    const t = new FileTracker();
    // t=10s: file appears, mtime just now → pending
    let r = t.observe([f("a.pdf", 100, 10_000)], 10_000, D);
    expect(r.ready).toHaveLength(0);
    expect(r.pending).toBe(1);
    // t=11s: still inside the debounce window
    r = t.observe([f("a.pdf", 100, 10_000)], 11_000, D);
    expect(r.ready).toHaveLength(0);
    // t=14s: unchanged for > 3 s and old enough → ready
    r = t.observe([f("a.pdf", 100, 10_000)], 14_000, D);
    expect(r.ready.map((x) => x.rel)).toEqual(["a.pdf"]);
    expect(r.pending).toBe(0);
  });

  it("a half-copied file (size keeps growing) never becomes ready until it stops growing", () => {
    const t = new FileTracker();
    let now = 0;
    let size = 0;
    for (let i = 0; i < 10; i++) {
      now += 2000;
      size += 50_000_000; // 50 MB per poll while copying
      const r = t.observe([f("big.pdf", size, now)], now, D);
      expect(r.ready).toHaveLength(0);
      expect(r.pending).toBe(1);
    }
    now += 2000;
    expect(t.observe([f("big.pdf", size, now - 2000)], now, D).ready).toHaveLength(0); // only 2 s since last change
    now += 2000;
    expect(t.observe([f("big.pdf", size, now - 4000)], now, D).ready.map((x) => x.rel)).toEqual(["big.pdf"]);
  });

  it("a file whose mtime is fresh is not ready even if the listing was stable (copy tools keep touching mtime)", () => {
    const t = new FileTracker();
    t.observe([f("x.epub", 5, 9_000)], 10_000, D);
    const r = t.observe([f("x.epub", 5, 9_000)], 12_000, D); // stable 2 s, mtime 3 s old
    expect(r.ready).toHaveLength(0);
    expect(t.observe([f("x.epub", 5, 9_000)], 13_500, D).ready).toHaveLength(1);
  });

  it("processed files are not returned again until they change; a changed file comes back", () => {
    const t = new FileTracker();
    const file = f("a.pdf", 100, 1000);
    t.observe([file], 10_000, D);
    expect(t.observe([file], 20_000, D).ready).toHaveLength(1);
    t.processedAs("a.pdf", fileSig(file));
    expect(t.observe([file], 30_000, D).ready).toHaveLength(0);
    const edited = f("a.pdf", 120, 31_000);
    t.observe([edited], 32_000, D);
    expect(t.observe([edited], 40_000, D).ready.map((x) => x.rel)).toEqual(["a.pdf"]);
  });

  it("markProcessed (loaded from the DB) skips unchanged files after a restart without hashing", () => {
    const t = new FileTracker();
    const file = f("book.epub", 777, 5);
    t.markProcessed("book.epub", fileSig(file));
    expect(t.observe([file], 100_000, D)).toMatchObject({ ready: [], pending: 0 });
    // a stale signature in the DB does not hide a changed file
    t.markProcessed("other.epub", "1:1");
    const changed = f("other.epub", 2, 2);
    t.observe([changed], 100_000, D);
    expect(t.observe([changed], 110_000, D).ready).toHaveLength(1);
  });

  it("reports removals once and forgets them; a returning file is treated as new", () => {
    const t = new FileTracker();
    const file = f("gone.txt", 1, 1);
    t.observe([file], 10_000, D);
    t.processedAs("gone.txt", fileSig(file));
    expect(t.observe([], 20_000, D).removed).toEqual(["gone.txt"]);
    expect(t.observe([], 30_000, D).removed).toEqual([]);
    t.observe([file], 40_000, D);
    expect(t.observe([file], 50_000, D).ready.map((x) => x.rel)).toEqual(["gone.txt"]);
  });

  it("rename = removal + new path (content matching is done by the scanner)", () => {
    const t = new FileTracker();
    t.observe([f("old-name.pdf", 9, 1)], 10_000, D);
    const r = t.observe([f("new-name.pdf", 9, 1)], 20_000, D);
    expect(r.removed).toEqual(["old-name.pdf"]);
    expect(t.observe([f("new-name.pdf", 9, 1)], 30_000, D).ready.map((x) => x.rel)).toEqual(["new-name.pdf"]);
  });

  it("force-scan debounce (1 s) makes settled files ready faster", () => {
    const t = new FileTracker();
    t.observe([f("q.md", 3, 1000)], 5000, 1000);
    expect(t.observe([f("q.md", 3, 1000)], 6200, 1000).ready).toHaveLength(1);
  });
});
