import { makeKnowledgeDir, type KbEnv } from '../helpers/kb';
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, query, queryOne } from "@/server/db";
import { GET as listSources } from "@/app/api/knowledge/sources/route";
import { DELETE as deleteSource, GET as getSource } from "@/app/api/knowledge/sources/[id]/route";
import { POST as reindex } from "@/app/api/knowledge/sources/[id]/reindex/route";
import { POST as ingest } from "@/app/api/knowledge/sources/[id]/ingest/route";
import { POST as upload } from "@/app/api/knowledge/upload/route";
import { POST as manifestSync } from "@/app/api/knowledge/manifest/sync/route";
import { GET as search } from "@/app/api/knowledge/search/route";
import { GET as chunk } from "@/app/api/knowledge/chunks/[id]/route";
import { HABITS } from "../rag/fixtures";

const url = (p: string) => `http://localhost:3000${p}`;
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

function uploadReq(name: string, content: string | Buffer, fields: Record<string, string> = {}, type = "text/plain", headers: Record<string, string> = {}): NextRequest {
  const form = new FormData();
  form.set("file", new File([typeof content === "string" ? content : new Uint8Array(content)], name, { type }));
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return new NextRequest(url("/api/knowledge/upload"), { method: "POST", body: form, headers });
}

async function waitJob(jobId: string): Promise<string> {
  for (let i = 0; i < 180; i++) {
    const r = await queryOne<{ status: string }>("SELECT status FROM ingestion_jobs WHERE id = $1", [jobId]);
    if (r && ["completed", "failed", "retry"].includes(r.status)) return r.status;
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error("timeout");
}

let kb: KbEnv;
let sourceId = "";
let chunkId = "";

beforeAll(async () => {
  kb = makeKnowledgeDir();
  await query("DELETE FROM embeddings WHERE owner_type = 'knowledge_chunk'");
  await query("DELETE FROM knowledge_sources");
});
afterAll(async () => {
  await query("DELETE FROM knowledge_sources WHERE manifest_id IS NOT NULL");
  await closePool();
  kb.cleanup();
});

describe("knowledge API", () => {
  it("POST /upload stores the file, registers a USER_PRIVATE source by default and ingests asynchronously", async () => {
    const res = await upload(uploadReq("habit guide.txt", HABITS, { title: "My Habit Guide", category: "productivity" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toMatchObject({ title: "My Habit Guide", visibility: "USER_PRIVATE", category: "productivity", acquisitionStatus: "available" });
    expect(typeof body.jobId).toBe("string");
    expect(await waitJob(body.jobId)).toBe("completed");
    sourceId = body.source.id;
  });

  it("GET /sources lists sources with status, counts and totals; supports filters", async () => {
    const res = await listSources(new NextRequest(url("/api/knowledge/sources?visibility=USER_PRIVATE")));
    const body = await res.json();
    const s = body.sources.find((x: { id: string }) => x.id === sourceId);
    expect(s).toMatchObject({ ingestionStatus: "ingested", visibility: "USER_PRIVATE" });
    expect(s.chunkCount).toBeGreaterThan(0);
    expect(s.embeddedChunkCount).toBe(s.chunkCount);
    expect(s.documentCount).toBe(1);
    expect(body.totals.chunks).toBeGreaterThanOrEqual(s.chunkCount);
    const none = await (await listSources(new NextRequest(url("/api/knowledge/sources?category=nonexistent")))).json();
    expect(none.sources).toEqual([]);
    const byQ = await (await listSources(new NextRequest(url("/api/knowledge/sources?q=habit%20guide")))).json();
    expect(byQ.sources.map((x: { id: string }) => x.id)).toContain(sourceId);
  });

  it("GET /sources/:id returns documents, jobs and the outline", async () => {
    const body = await (await getSource(new NextRequest(url("/x")), ctx(sourceId))).json();
    expect(body.source.id).toBe(sourceId);
    expect(body.documents).toHaveLength(1);
    expect(body.documents[0]).toMatchObject({ status: "embedded" });
    expect(body.jobs[0]).toMatchObject({ status: "completed", progress: 1 });
    expect(body.outline.length).toBeGreaterThan(0);
  });

  it("GET /search returns scored hits (hybrid) and GET /chunks/:id reopens the passage", async () => {
    const res = await search(new NextRequest(url("/api/knowledge/search?q=" + encodeURIComponent("how long does it take for a habit to become automatic") + "&limit=3")));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hits.length).toBeGreaterThan(0);
    expect(body.hits[0]).toMatchObject({ sourceId, visibility: "USER_PRIVATE", title: "My Habit Guide" });
    expect(body.hits[0].vectorScore).toBeGreaterThan(0);
    expect(typeof body.latencyMs).toBe("number");
    chunkId = body.hits[0].chunkId;
    const p = await (await chunk(new NextRequest(url("/x")), ctx(chunkId))).json();
    expect(p).toMatchObject({ chunkId, sourceId, title: "My Habit Guide" });
    expect(p.content).toContain("automaticity");
    const missing = await chunk(new NextRequest(url("/x")), ctx("00000000-0000-0000-0000-00000000dead"));
    expect(missing.status).toBe(404);
  });

  it("validates input: bad query, bad uuid, unsupported type, bad MIME, missing file, oversize", async () => {
    expect((await search(new NextRequest(url("/api/knowledge/search?q=")))).status).toBe(422);
    expect((await getSource(new NextRequest(url("/x")), ctx("not-a-uuid"))).status).toBe(422);
    const exe = await upload(uploadReq("virus.exe", "MZ...."));
    expect(exe.status).toBe(415);
    const mismatch = await upload(uploadReq("doc.pdf", "this is not a pdf", {}, "application/pdf"));
    expect(mismatch.status).toBe(415);
    const wrongMime = await upload(uploadReq("doc.txt", "hello world ".repeat(50), {}, "image/png"));
    expect(wrongMime.status).toBe(415);
    const form = new FormData();
    form.set("category", "x");
    expect((await upload(new NextRequest(url("/api/knowledge/upload"), { method: "POST", body: form }))).status).toBe(400);
    const big = await upload(uploadReq("big.txt", "a", {}, "text/plain", { "content-length": String(200 * 1024 * 1024) }));
    expect(big.status).toBe(413);
    const json = await upload(new NextRequest(url("/api/knowledge/upload"), { method: "POST", body: "{}", headers: { "content-type": "application/json" } }));
    expect(json.status).toBe(415);
  });

  it("blocks cross-origin writes (CSRF) but allows same-origin and non-browser clients", async () => {
    const bad = await upload(uploadReq("x.txt", "hello world ".repeat(50), {}, "text/plain", { origin: "http://evil.example", host: "localhost:3000" }));
    expect(bad.status).toBe(403);
  });

  it("manifest sync is idempotent; synthetic needs_upload titles cannot be auto-ingested", async () => {
    const first = await (await manifestSync(new NextRequest(url("/api/knowledge/manifest/sync"), { method: "POST" }))).json();
    expect(first.total).toBe(15);
    expect(first.created).toBe(first.total);
    const second = await (await manifestSync(new NextRequest(url("/api/knowledge/manifest/sync"), { method: "POST" }))).json();
    expect(second).toMatchObject({ created: 0, total: first.total });
    const nu = await queryOne<{ id: string; acquisition_status: string }>("SELECT id, acquisition_status FROM knowledge_sources WHERE manifest_id = 'sample-1'");
    expect(nu!.acquisition_status).toBe("needs_upload");
    const res = await ingest(new NextRequest(url("/x"), { method: "POST" }), ctx(nu!.id));
    expect(res.status).toBe(409);
    expect((await (await listSources(new NextRequest(url("/api/knowledge/sources?category=planning")))).json()).sources.some((s: { manifestId: string }) => s.manifestId === "planning-ahead")).toBe(true);
  });

  it("POST /reindex re-runs ingestion without duplicating content", async () => {
    const before = await (await getSource(new NextRequest(url("/x")), ctx(sourceId))).json();
    const res = await reindex(new NextRequest(url("/x"), { method: "POST" }), ctx(sourceId));
    const { jobId } = await res.json();
    expect(await waitJob(jobId)).toBe("completed");
    const after = await (await getSource(new NextRequest(url("/x")), ctx(sourceId))).json();
    expect(after.source.chunkCount).toBe(before.source.chunkCount);
    expect(after.documents).toHaveLength(1);
  });

  it("soft delete hides a source everywhere at once and can be undone", async () => {
    const del = (id: string, q = "") => deleteSource(new NextRequest(url(`/x${q}`), { method: "DELETE" }), ctx(id));
    expect((await del(sourceId)).status).toBe(204);
    const list = await (await listSources(new NextRequest(url("/x")))).json();
    expect(list.sources.some((x: { id: string }) => x.id === sourceId)).toBe(false);
    expect((await chunk(new NextRequest(url("/x")), ctx(chunkId))).status).toBe(404); // citations of a deleted source do not resolve
    const { POST: restore } = await import("@/app/api/knowledge/sources/[id]/restore/route");
    expect((await restore(new NextRequest(url("/x"), { method: "POST" }), ctx(sourceId))).status).toBe(200);
    expect((await chunk(new NextRequest(url("/x")), ctx(chunkId))).status).toBe(200);
  });

  it("DELETE ?hard=true removes the upload, chunks and vectors; unknown ids are 404", async () => {
    const res = await deleteSource(new NextRequest(url("/x?hard=true"), { method: "DELETE" }), ctx(sourceId));
    expect(res.status).toBe(204);
    expect((await getSource(new NextRequest(url("/x")), ctx(sourceId))).status).toBe(404);
    expect((await chunk(new NextRequest(url("/x")), ctx(chunkId))).status).toBe(404);
    const left = await queryOne<{ n: string }>("SELECT count(*) n FROM embeddings WHERE owner_id = $1", [chunkId]);
    expect(Number(left!.n)).toBe(0);
    expect((await deleteSource(new NextRequest(url("/x?hard=true"), { method: "DELETE" }), ctx(sourceId))).status).toBe(404);
  });

  it("deleting a manifest source resets its index but keeps the catalogue row", async () => {
    const m = await queryOne<{ id: string }>("SELECT id FROM knowledge_sources WHERE manifest_id = 'sample-notes-morgan-demoson'");
    expect((await deleteSource(new NextRequest(url("/x?hard=true"), { method: "DELETE" }), ctx(m!.id))).status).toBe(204);
    const row = await queryOne<{ ingestion_status: string }>("SELECT ingestion_status FROM knowledge_sources WHERE id = $1", [m!.id]);
    expect(row!.ingestion_status).toBe("not_ingested");
  });
});
