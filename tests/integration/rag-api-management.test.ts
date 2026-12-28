/** HTTP contract of the new knowledge routes (called as handlers, real DB, live embeddings where indexing is involved). */
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, query, queryOne } from "@/server/db";
import { ingestUpload, syncManifest } from "@/server/rag";
import { DELETE as delSource, GET as getSource, PATCH as patchSource } from "@/app/api/knowledge/sources/[id]/route";
import { GET as listSources } from "@/app/api/knowledge/sources/route";
import { POST as bulk } from "@/app/api/knowledge/sources/bulk/route";
import { POST as restore } from "@/app/api/knowledge/sources/[id]/restore/route";
import { POST as replace } from "@/app/api/knowledge/sources/[id]/replace/route";
import { GET as sourceSearch } from "@/app/api/knowledge/sources/[id]/search/route";
import { GET as ctxEstimate, POST as ctxStart } from "@/app/api/knowledge/sources/[id]/contextual/route";
import { GET as watcherGet, POST as watcherPost } from "@/app/api/knowledge/watcher/route";
import { POST as addUrl } from "@/app/api/knowledge/url/route";
import { POST as reindexVec } from "@/app/api/knowledge/vectors/reindex/route";
import { makeKnowledgeDir, resetKnowledge, waitFor, type KbEnv } from "../helpers/kb";
import { CONTROL, HABITS } from "../rag/fixtures";

const url = (p: string) => `http://localhost:3000${p}`;
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const json = (method: string, p: string, body?: unknown) => new NextRequest(url(p), { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
let kb: KbEnv;
let id: string;

beforeAll(async () => {
  kb = makeKnowledgeDir("pw-apimgmt-");
  await syncManifest();
  await resetKnowledge();
  const r = await ingestUpload({ filename: "api.md", buffer: Buffer.from(HABITS), mime: "text/markdown", title: "API Source" });
  id = r.source.id;
  await waitFor(async () => (await queryOne<{ s: string }>("SELECT ingestion_status s FROM knowledge_sources WHERE id = $1", [id]))?.s === "ingested", 90_000);
}, 120_000);
afterAll(async () => {
  await resetKnowledge();
  await closePool();
  kb.cleanup();
});

describe("PATCH /sources/:id", () => {
  it("validates the body strictly (unknown fields, bad ranges) and edits metadata", async () => {
    expect((await patchSource(json("PATCH", "/x", { enabled: "yes" }), ctx(id))).status).toBe(422);
    expect((await patchSource(json("PATCH", "/x", { authority: 7 }), ctx(id))).status).toBe(422);
    expect((await patchSource(json("PATCH", "/x", { isAdmin: true }), ctx(id))).status).toBe(422);
    expect((await patchSource(json("PATCH", "/x", { title: "" }), ctx(id))).status).toBe(422);
    expect((await patchSource(json("PATCH", "/x", { title: "x" }), ctx("not-a-uuid"))).status).toBe(422);
    const ok = await patchSource(json("PATCH", "/x", { title: "Renamed", author: "Ann Author", publicationYear: 1999, category: "psychology", authority: 0.9, notes: "hi" }), ctx(id));
    expect(ok.status).toBe(200);
    const dto = await ok.json();
    expect(dto).toMatchObject({ title: "Renamed", author: "Ann Author", publicationYear: 1999, category: "psychology", notes: "hi", enabled: true });
    expect(dto.authority).toBeCloseTo(0.9);
  });
  it("enable/disable is reflected in listing, filters and counts", async () => {
    await patchSource(json("PATCH", "/x", { enabled: false }), ctx(id));
    const all = await (await listSources(new NextRequest(url("/x")))).json();
    expect(all.totals.disabledSources).toBe(1);
    expect(all.totals.chunks).toBe(0);
    const dis = await (await listSources(new NextRequest(url("/x?status=disabled")))).json();
    expect(dis.sources.map((s: { id: string }) => s.id)).toEqual([id]);
    const ready = await (await listSources(new NextRequest(url("/x?status=ready")))).json();
    expect(ready.sources.some((s: { id: string }) => s.id === id)).toBe(true); // disabled but its index is intact
    await patchSource(json("PATCH", "/x", { enabled: true }), ctx(id));
    expect((await (await listSources(new NextRequest(url("/x")))).json()).totals.chunks).toBeGreaterThan(0);
  });
  it("list filters: bad enum is rejected, tier/category/status work", async () => {
    expect((await listSources(new NextRequest(url("/x?status=bogus")))).status).toBe(422);
    expect((await listSources(new NextRequest(url("/x?tier=9")))).status).toBe(422);
    expect((await (await listSources(new NextRequest(url("/x?category=psychology&status=ready")))).json()).sources.some((s: { id: string }) => s.id === id)).toBe(true);
    expect((await (await listSources(new NextRequest(url("/x?category=nonexistent")))).json()).sources).toHaveLength(0);
  });
});

describe("soft delete / restore / bulk", () => {
  it("DELETE is soft by default; restore brings it back; unknown id → 404", async () => {
    expect((await delSource(json("DELETE", "/x"), ctx(id))).status).toBe(204);
    expect((await (await listSources(new NextRequest(url("/x")))).json()).sources.some((s: { id: string }) => s.id === id)).toBe(false);
    expect((await (await listSources(new NextRequest(url("/x?includeDeleted=true")))).json()).sources.find((s: { id: string }) => s.id === id).deletedAt).toBeTruthy();
    expect((await restore(json("POST", `/api/knowledge/sources/${id}/restore`), ctx(id))).status).toBe(200);
    expect((await restore(json("POST", `/api/knowledge/sources/${id}/restore`), ctx(id))).status).toBe(404);
    expect((await delSource(json("DELETE", "/x"), ctx("00000000-0000-4000-8000-000000000000"))).status).toBe(404);
  });
  it("POST /sources/bulk validates input and reports affected counts", async () => {
    expect((await bulk(json("POST", "/api/knowledge/sources/bulk", { ids: [], action: "disable" }))).status).toBe(422);
    expect((await bulk(json("POST", "/api/knowledge/sources/bulk", { ids: ["nope"], action: "disable" }))).status).toBe(422);
    expect((await bulk(json("POST", "/api/knowledge/sources/bulk", { ids: [id], action: "explode" }))).status).toBe(422);
    expect(await (await bulk(json("POST", "/api/knowledge/sources/bulk", { ids: [id, id], action: "disable" }))).json()).toEqual({ affected: 1 });
    expect(await (await bulk(json("POST", "/api/knowledge/sources/bulk", { ids: [id], action: "enable" }))).json()).toEqual({ affected: 1 });
  });
});

describe("search inside one source, contextual estimate, replace", () => {
  it("GET /sources/:id/search returns hits from that source only", async () => {
    const r = await (await sourceSearch(new NextRequest(url("/x?q=how%20do%20habits%20become%20automatic")), ctx(id))).json();
    expect(r.hits.length).toBeGreaterThan(0);
    expect(r.hits.every((h: { sourceId: string }) => h.sourceId === id)).toBe(true);
    expect((await sourceSearch(new NextRequest(url("/x")), ctx(id))).status).toBe(422);
  }, 60_000);

  it("contextual: GET estimates cost without spending; POST requires explicit confirmation", async () => {
    const est = await (await ctxEstimate(new NextRequest(url("/x")), ctx(id))).json();
    expect(est).toMatchObject({ alreadyContextual: false });
    expect(est.chunks).toBeGreaterThan(0);
    expect(est.usd).toBeGreaterThanOrEqual(0);
    expect(est.note).toMatch(/assumed prices/i);
    expect((await ctxStart(json("POST", `/api/knowledge/sources/${id}/contextual`, {}), ctx(id))).status).toBe(422);
    expect((await ctxStart(json("POST", `/api/knowledge/sources/${id}/contextual`, { confirm: false }), ctx(id))).status).toBe(422);
    expect((await queryOne<{ c: boolean }>("SELECT contextual c FROM knowledge_sources WHERE id = $1", [id]))!.c).toBe(false); // nothing happened
  });

  it("POST /sources/:id/replace validates the upload and queues a re-index", async () => {
    const bad = new NextRequest(url(`/api/knowledge/sources/${id}/replace`), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect((await replace(bad, ctx(id))).status).toBe(415);
    const empty = new FormData();
    expect((await replace(new NextRequest(url(`/api/knowledge/sources/${id}/replace`), { method: "POST", body: empty }), ctx(id))).status).toBe(400);
    const exe = new FormData();
    exe.set("file", new File([new Uint8Array([0x4d, 0x5a, 0, 0])], "evil.exe", { type: "application/octet-stream" }));
    expect((await replace(new NextRequest(url(`/api/knowledge/sources/${id}/replace`), { method: "POST", body: exe }), ctx(id))).status).toBe(415);
    const ok = new FormData();
    ok.set("file", new File([CONTROL + "\n\n" + "A replacement text about what is in our power. ".repeat(20)], "api.md", { type: "text/markdown" }));
    const res = await replace(new NextRequest(url(`/api/knowledge/sources/${id}/replace`), { method: "POST", body: ok }), ctx(id));
    expect(res.status).toBe(200);
    expect((await res.json()).jobId).toBeTruthy();
    await waitFor(async () => (await queryOne<{ v: number }>("SELECT max(version) v FROM knowledge_documents WHERE source_id = $1", [id]))?.v === 2, 120_000);
    const detail = await (await getSource(new NextRequest(url("/x")), ctx(id))).json();
    expect(detail.documents[0].version).toBe(2);
  }, 180_000);
});

describe("watcher and URL routes", () => {
  it("GET /watcher returns the status contract; POST pause/resume/scan validate and act", async () => {
    const w = await (await watcherGet(new NextRequest(url("/x")))).json();
    expect(w).toMatchObject({ folder: "knowledge/sources", paused: false, intervalSeconds: expect.any(Number), events: expect.any(Array) });
    expect((await watcherPost(json("POST", "/api/knowledge/watcher", { action: "explode" }))).status).toBe(422);
    const paused = await (await watcherPost(json("POST", "/api/knowledge/watcher", { action: "pause" }))).json();
    expect(paused).toMatchObject({ paused: true, enabled: false });
    const resumed = await (await watcherPost(json("POST", "/api/knowledge/watcher", { action: "resume" }))).json();
    expect(resumed).toMatchObject({ paused: false, enabled: true });
    const scan = await watcherPost(json("POST", "/api/knowledge/watcher", { action: "scan" }));
    expect(scan.status).toBe(200);
    await query("UPDATE kb_watch_state SET scanning = false");
  });
  it("POST /url rejects bad input with 422 and local targets with 400", async () => {
    expect((await addUrl(json("POST", "/api/knowledge/url", { url: "not a url" }))).status).toBe(422);
    expect((await addUrl(json("POST", "/api/knowledge/url", {}))).status).toBe(422);
    const res = await addUrl(json("POST", "/api/knowledge/url", { url: "http://localhost:3000/api/export" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/local|private/i);
  });
  it("POST /vectors/reindex rebuilds the HNSW index (REINDEX CONCURRENTLY) and reports sizes", async () => {
    const r = await (await reindexVec(json("POST", "/api/knowledge/vectors/reindex"))).json();
    expect(r.before).toBeGreaterThan(0);
    expect(r.after).toBeGreaterThan(0);
    expect(r.ms).toBeGreaterThanOrEqual(0);
    const idx = await queryOne<{ n: string }>("SELECT count(*) n FROM pg_indexes WHERE indexname = 'embeddings_hnsw_idx'");
    expect(Number(idx!.n)).toBe(1);
    const valid = await queryOne<{ indisvalid: boolean }>("SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'embeddings_hnsw_idx'");
    expect(valid!.indisvalid).toBe(true);
  }, 120_000);
});
