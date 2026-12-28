/**
 * Source management with LIVE embeddings: enable/disable, metadata edits reflected in citations, soft delete + undo + purge, bulk actions,
 * replace-file ATOMICITY under concurrent retrieval, edition de-duplication, delete-while-retrieving, zero-doc and all-disabled behaviour.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, query, queryOne, queryRows } from "@/server/db";
import {
  bulkSourceAction, deleteKnowledgeSource, hybridSearch, ingestSource, ingestUpload, knowledgeStats, listKnowledgeSources, purgeSoftDeleted, replaceSourceFile,
  restoreSource, retrieveKnowledge, searchWithinSource, softDeleteSource, syncManifest, updateKnowledgeSource, processIngestionQueue, markEditionDuplicates,
} from "@/server/rag";
import { count, makeKnowledgeDir, resetKnowledge, sleep, waitFor, type KbEnv } from "../helpers/kb";
import { CONTROL, HABITS, MONEY } from "../rag/fixtures";

let kb: KbEnv;
const upload = async (name: string, text: string, opts: { title?: string; author?: string; visibility?: "PUBLIC" | "USER_PRIVATE" } = {}) => {
  const r = await ingestUpload({ filename: name, buffer: Buffer.from(text), mime: "text/markdown", ...opts });
  await waitFor(async () => (await queryOne<{ s: string }>("SELECT ingestion_status s FROM knowledge_sources WHERE id = $1", [r.source.id]))?.s === "ingested", 90_000);
  return r.source.id;
};
const lexical = (q: string, ids?: string[]) => hybridSearch({ query: q, mode: "lexical", limit: 20, filters: ids ? { sourceIds: ids } : undefined });

beforeAll(async () => {
  kb = makeKnowledgeDir("pw-mgmt-");
  await syncManifest();
  await resetKnowledge();
}, 60_000);
afterAll(async () => {
  await resetKnowledge();
  await closePool();
  kb.cleanup();
});

describe("zero documents", () => {
  it("retrieval, search and stats work on an empty library", async () => {
    expect((await retrieveKnowledge({ query: "anything at all" })).evidence).toEqual([]);
    expect((await hybridSearch({ query: "anything" })).hits).toEqual([]);
    const s = await knowledgeStats();
    expect(s.chunks).toBe(0);
    const l = await listKnowledgeSources();
    expect(l.totals).toMatchObject({ chunks: 0, embeddedChunks: 0, disabledSources: 0 });
  });
});

describe("enable / disable", () => {
  let habits: string;
  let money: string;
  beforeAll(async () => {
    habits = await upload("habits.md", HABITS, { title: "Habit Guide", author: "A. Writer" });
    money = await upload("money.md", MONEY, { title: "Money Primer", author: "B. Saver" });
  }, 120_000);

  it("a disabled source disappears from retrieval, search, passages and counts WITHOUT being deleted or re-indexed", async () => {
    const before = await knowledgeStats();
    await updateKnowledgeSource(habits, { enabled: false });
    expect((await lexical("habit automatic cue routine")).hits.some((h) => h.sourceId === habits)).toBe(false);
    const vec = await hybridSearch({ query: "how long do habits take to form", mode: "hybrid", limit: 20 });
    expect(vec.hits.some((h) => h.sourceId === habits)).toBe(false);
    const r = await retrieveKnowledge({ query: "how long do habits take to form", rerank: false });
    expect(r.evidence.some((e) => e.source.sourceId === habits)).toBe(false);
    const list = await listKnowledgeSources();
    expect(list.totals.disabledSources).toBe(1);
    expect(list.totals.chunks).toBeLessThan(before.chunks);
    expect((await knowledgeStats()).chunks).toBeLessThan(before.chunks);
    // data untouched
    expect(await count("SELECT count(*) AS n FROM knowledge_chunks WHERE source_id = $1", [habits])).toBeGreaterThan(0);
    expect(await count("SELECT count(*) AS n FROM embeddings e JOIN knowledge_chunks c ON c.id = e.owner_id WHERE c.source_id = $1", [habits])).toBeGreaterThan(0);
    // other source unaffected
    expect((await lexical("emergency fund index funds compounding")).hits.some((h) => h.sourceId === money)).toBe(true);
    // re-enable restores it instantly
    await updateKnowledgeSource(habits, { enabled: true });
    expect((await lexical("habit automatic cue routine")).hits.some((h) => h.sourceId === habits)).toBe(true);
  }, 60_000);

  it("ALL sources disabled ⇒ clean empty results, no errors", async () => {
    await bulkSourceAction([habits, money], "disable");
    expect((await retrieveKnowledge({ query: "habits and money" })).evidence).toEqual([]);
    expect((await hybridSearch({ query: "habits and money" })).hits).toEqual([]);
    expect((await listKnowledgeSources()).totals.chunks).toBe(0);
    await bulkSourceAction([habits, money], "enable");
    expect((await lexical("emergency fund")).hits.length).toBeGreaterThan(0);
  }, 60_000);

  it("search inside one source only returns that source", async () => {
    const r = await searchWithinSource(money, "how long does it take to build a habit");
    expect(r.hits.every((h) => h.sourceId === money)).toBe(true);
  }, 60_000);
});

describe("metadata edits are reflected in citations immediately", () => {
  it("title, author, year, category and authority", async () => {
    const id = await upload("control.md", CONTROL, { title: "On Power", author: "Old Author" });
    await updateKnowledgeSource(id, { title: "On What Is In Our Power", author: "Pat Dummerton (trans.)", publicationYear: 1890, category: "Philosophy!", authority: 0.95, notes: "my favourite" });
    const r = await retrieveKnowledge({ query: "what is in our power and what is not", rerank: false, sourceIds: [id] });
    expect(r.evidence.length).toBeGreaterThan(0);
    for (const e of r.evidence) {
      expect(e.source.title).toBe("On What Is In Our Power");
      expect(e.source.author).toBe("Pat Dummerton (trans.)");
      expect(e.source.publicationYear).toBe(1890);
      expect(e.source.domain).toBe("philosophy");
      expect(e.authority).toBeCloseTo(0.95, 2);
    }
    const row = await queryOne<{ title: string; author: string }>("SELECT d.title, d.author FROM knowledge_documents d WHERE d.source_id = $1", [id]);
    expect(row).toMatchObject({ title: "On What Is In Our Power", author: "Pat Dummerton (trans.)" });
    // the keyword index follows the new title as well (title is part of the search vector)
    expect((await lexical("Pat Dummerton power", [id])).hits.length).toBeGreaterThan(0);
    await expect(updateKnowledgeSource(id, { authority: 5 })).resolves.toBeUndefined(); // clamped, not an error
    expect((await queryOne<{ authority: number }>("SELECT authority FROM knowledge_sources WHERE id = $1", [id]))!.authority).toBe(1);
    await expect(updateKnowledgeSource("00000000-0000-0000-0000-000000000000", { title: "x" })).rejects.toThrow(/not found/i);
  }, 90_000);
});

describe("catalogue edits survive manifest syncs", () => {
  it("an edited reading-list entry keeps your values; untouched entries still follow the manifest", async () => {
    await syncManifest(); // beforeAll cleared the catalogue rows
    const edited = (await queryOne<{ id: string }>("SELECT id FROM knowledge_sources WHERE manifest_id = 'sample-notes-morgan-demoson'"))!.id;
    const other = (await queryOne<{ id: string; title: string }>("SELECT id, title FROM knowledge_sources WHERE manifest_id = 'sample-guide'"))!;
    await updateKnowledgeSource(edited, { title: "My Sample Notes", authority: 0.2, notes: "mine", category: "journal" });
    // Both edited and untouched rows must refresh non-editable URL metadata from this URL-free synthetic manifest.
    await query("UPDATE knowledge_sources SET source_url = 'https://stale.example' WHERE id = $1", [edited]);
    await query("UPDATE knowledge_sources SET title = 'stale title', source_url = 'https://stale.example' WHERE id = $1", [other.id]); // simulates an older manifest
    await syncManifest();
    const a = (await queryOne<{ title: string; authority: number; notes: string; category: string; source_url: string | null }>("SELECT title, authority, notes, category, source_url FROM knowledge_sources WHERE id = $1", [edited]))!;
    expect(a).toMatchObject({ title: "My Sample Notes", notes: "mine", category: "journal" });
    expect(a.authority).toBeCloseTo(0.2);
    expect(a.source_url).toBeNull(); // non-editable fields still follow the URL-free synthetic manifest
    const b = (await queryOne<{ title: string; source_url: string | null }>("SELECT title, source_url FROM knowledge_sources WHERE id = $1", [other.id]))!;
    expect(b.title).toBe(other.title); // untouched entries are refreshed from the manifest
    expect(b.source_url).toBeNull();
  });
});

describe("soft delete, undo, purge", () => {
  it("hides at once everywhere, restores intact, and is hard-deleted after the grace period", async () => {
    const id = await upload("soft.md", MONEY + "\n\nThe unique-marker-zebra-quokka appears only here.", { title: "Soft Delete Me" });
    expect((await lexical("zebra quokka", [id])).hits.length).toBeGreaterThan(0);
    await softDeleteSource(id);
    expect((await lexical("zebra quokka")).hits).toEqual([]);
    expect((await listKnowledgeSources()).sources.some((s) => s.id === id)).toBe(false);
    expect((await listKnowledgeSources({ includeDeleted: true })).sources.find((s) => s.id === id)?.deletedAt).toBeTruthy();
    expect((await retrieveKnowledge({ query: "zebra quokka", rerank: false })).evidence.some((e) => e.source.sourceId === id)).toBe(false);
    await restoreSource(id); // undo
    expect((await lexical("zebra quokka", [id])).hits.length).toBeGreaterThan(0);
    await expect(restoreSource(id)).rejects.toThrow(/nothing to restore/i);
    // purge respects the grace window
    await softDeleteSource(id);
    expect(await purgeSoftDeleted(60)).toBe(0);
    await query("UPDATE knowledge_sources SET deleted_at = now() - interval '2 minutes' WHERE id = $1", [id]);
    expect(await purgeSoftDeleted(60)).toBe(1);
    expect(await queryOne("SELECT 1 FROM knowledge_sources WHERE id = $1", [id])).toBeNull();
    expect(await count("SELECT count(*) AS n FROM embeddings e WHERE e.owner_type = 'knowledge_chunk' AND NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.id = e.owner_id)")).toBe(0);
  }, 90_000);

  it("bulk actions: disable, enable, delete, restore, reindex", async () => {
    const a = await upload("bulk-a.md", HABITS, { title: "Bulk A" });
    const b = await upload("bulk-b.md", CONTROL, { title: "Bulk B" });
    expect(await bulkSourceAction([a, b, a], "disable")).toEqual({ affected: 2 });
    expect(await bulkSourceAction([a, b], "enable")).toEqual({ affected: 2 });
    expect(await bulkSourceAction([a], "delete")).toEqual({ affected: 1 });
    expect(await bulkSourceAction([a], "restore")).toEqual({ affected: 1 });
    expect(await bulkSourceAction([b], "reindex")).toEqual({ affected: 1 });
    await waitFor(async () => (await processIngestionQueue(), (await count("SELECT count(*) AS n FROM ingestion_jobs WHERE status IN ('queued','running')")) === 0), 90_000);
    expect(await bulkSourceAction([], "delete")).toEqual({ affected: 0 });
  }, 120_000);
});

describe("replace file: atomic swap while searches are running", () => {
  it("a concurrent searcher never sees zero results and never a mix of the old and new versions", async () => {
    const id = await upload("novel.md", `${HABITS}\n\nThe old-edition-marker-aardvark sentence only exists in version one. ${"Ancient filler about habit loops and cues. ".repeat(10)}`, { title: "Swap Test" });
    const docV1 = (await queryOne<{ id: string }>("SELECT id FROM knowledge_documents WHERE source_id = $1", [id]))!.id;
    const observed: Array<{ docs: string[]; n: number }> = [];
    let stop = false;
    const searcher = (async () => {
      while (!stop) {
        const r = await hybridSearch({ query: "habit cue routine repetition automatic", mode: "lexical", limit: 30, filters: { sourceIds: [id] } });
        observed.push({ docs: [...new Set(r.hits.map((h) => h.documentId))], n: r.hits.length });
        await sleep(15);
      }
    })();
    await sleep(100);
    const newText = `${CONTROL}\n\n${HABITS.replace(/habit/gi, "routine")}\n\nThe new-edition-marker-pangolin sentence only exists in version two. ${"Fresh filler about cues and routines and repetition. ".repeat(10)}`;
    await replaceSourceFile(id, { filename: "novel.md", buffer: Buffer.from(newText), mime: "text/markdown" });
    await waitFor(async () => (await processIngestionQueue(), (await queryOne<{ v: number }>("SELECT max(version) v FROM knowledge_documents WHERE source_id = $1", [id]))?.v === 2), 120_000);
    await sleep(200);
    stop = true;
    await searcher;
    expect(observed.length).toBeGreaterThan(10);
    for (const o of observed) {
      expect(o.n, "searcher saw an empty library mid-swap").toBeGreaterThan(0);
      expect(o.docs.length, "searcher saw chunks from two document versions at once").toBe(1);
    }
    const docsSeen = new Set(observed.flatMap((o) => o.docs));
    expect(docsSeen.has(docV1)).toBe(true); // v1 served until the swap
    expect(docsSeen.size).toBe(2); // …then v2
    expect((await lexical("pangolin", [id])).hits.length).toBeGreaterThan(0);
    expect((await lexical("aardvark", [id])).hits).toEqual([]);
    expect(await count("SELECT count(*) AS n FROM knowledge_documents WHERE source_id = $1", [id])).toBe(1);
  }, 240_000);
});

describe("edition de-duplication", () => {
  it("flags the second copy of a work, prefers the higher-authority one, and 'not a duplicate' sticks", async () => {
    const best = await upload("sample-notes-a.md", HABITS, { title: "Sample Notes", author: "Morgan Demoson", visibility: "PUBLIC" });
    await query("UPDATE knowledge_sources SET authority = 0.95 WHERE id = $1", [best]);
    const other = await upload("sample-notes-b.md", HABITS.replace("habit", "custom"), { title: "The Sample Notes (new translation)", author: "Demoson, Morgan", visibility: "PUBLIC" });
    await markEditionDuplicates(other);
    const rows = await queryRows<{ id: string; duplicate_of: string | null }>("SELECT id, duplicate_of FROM knowledge_sources WHERE id = ANY($1::uuid[])", [[best, other]]);
    expect(rows.find((r) => r.id === other)!.duplicate_of).toBe(best);
    expect(rows.find((r) => r.id === best)!.duplicate_of).toBeNull();
    const dto = (await listKnowledgeSources()).sources.find((s) => s.id === other)!;
    expect(dto.duplicateOf).toMatchObject({ id: best, title: "Sample Notes" });
    const r = await retrieveKnowledge({ query: "repetition in a stable context makes behaviour automatic", rerank: false, sourceIds: [best, other] });
    const first = r.evidence.find((e) => e.source.sourceId === best || e.source.sourceId === other)!;
    expect(first.source.sourceId).toBe(best);
    // the penalty only applies while the preferred copy is searchable: switch it off and the other copy is no longer treated as a duplicate
    const flagOf = async () => (await hybridSearch({ query: "repetition in a stable context makes behaviour automatic", mode: "lexical", limit: 5, filters: { sourceIds: [other] } })).hits[0].duplicate;
    expect(await flagOf()).toBe(true);
    await updateKnowledgeSource(best, { enabled: false });
    expect(await flagOf()).toBe(false);
    await updateKnowledgeSource(best, { enabled: true });
    expect(await flagOf()).toBe(true);
    await updateKnowledgeSource(other, { notDuplicate: true });
    await markEditionDuplicates(other);
    expect((await queryOne<{ d: string | null }>("SELECT duplicate_of d FROM knowledge_sources WHERE id = $1", [other]))!.d).toBeNull();
  }, 120_000);
});

describe("deleting a source while a chat is retrieving from it", () => {
  it("in-flight retrievals never throw", async () => {
    const id = await upload("ephemeral.md", HABITS + "\n\n" + MONEY, { title: "Ephemeral" });
    const errors: string[] = [];
    let stop = false;
    const workers = Array.from({ length: 4 }, () =>
      (async () => {
        while (!stop) {
          try {
            await retrieveKnowledge({ query: "habit cue routine emergency fund compounding", rerank: false, candidates: 20 });
          } catch (e) {
            errors.push((e as Error).message);
          }
        }
      })(),
    );
    await sleep(800);
    await deleteKnowledgeSource(id);
    await sleep(800);
    stop = true;
    await Promise.all(workers);
    expect(errors).toEqual([]);
  }, 120_000);
});

describe("idempotence & concurrency", () => {
  it("the same file uploaded twice at the same moment yields ONE source", async () => {
    const buf = Buffer.from(HABITS + "\n\nconcurrency-marker-lemur");
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => ingestUpload({ filename: "same.md", buffer: buf, mime: "text/markdown" })));
    expect(new Set([a.source.id, b.source.id, c.source.id]).size).toBe(1);
    expect([a, b, c].filter((x) => x.duplicate).length).toBe(2);
    await waitFor(async () => (await queryOne<{ s: string }>("SELECT ingestion_status s FROM knowledge_sources WHERE id = $1", [a.source.id]))?.s === "ingested", 90_000);
    expect(await count("SELECT count(*) AS n FROM knowledge_documents WHERE source_id = $1", [a.source.id])).toBe(1);
    const again = await ingestSource(a.source.id);
    expect(again.status).toBe("skipped");
  }, 120_000);
});
