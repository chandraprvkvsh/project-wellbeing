import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dataPaths, LOCAL_USER_ID } from "@/server/config";
import { closePool, query, queryOne } from "@/server/db";
import { BACKUP_RETENTION, clearVectors, createBackup, dataStats, globalSearch, listBackups, rebuildEmbeddings } from "@/server/data";
import { GET as searchRoute } from "@/app/api/search/route";
import { GET as statsRoute } from "@/app/api/data/stats/route";
import { POST as clearRoute } from "@/app/api/data/clear-vectors/route";
import { POST as rebuildRoute } from "@/app/api/data/rebuild-embeddings/route";
import { POST as backupRoute } from "@/app/api/data/backup/route";
import { GET as backupsRoute } from "@/app/api/data/backups/route";
import { GET as exportRoute } from "@/app/api/export/route";
import { POST as importRoute } from "@/app/api/import/route";
import { ids, kids, req, seedKnowledge, seedPersonal, seedPersonalVectors, useOfflineAI, wipeAll } from "./data-helpers";
import JSZip from "jszip";

const count = async (sql: string) => Number((await queryOne<{ n: string }>(sql))!.n);

beforeAll(() => useOfflineAI(""));
beforeEach(wipeAll);
afterAll(async () => {
  await wipeAll();
  await closePool();
});

describe("vectors", () => {
  it("clear-vectors removes only the requested scope", async () => {
    await seedPersonal();
    await seedKnowledge();
    await seedPersonalVectors();
    expect((await clearVectors("personal")).cleared).toBe(3);
    expect(await count("SELECT count(*)::text n FROM embeddings WHERE owner_type = 'knowledge_chunk'")).toBe(2);
    expect(await count("SELECT count(*)::text n FROM embedding_cache")).toBe(1); // cache only cleared with `all`
    const k = await clearVectors("knowledge");
    expect(k.cleared).toBe(2);
    expect((await queryOne<{ status: string }>(`SELECT status FROM knowledge_documents WHERE id = '${kids.pubDoc}'`))!.status).toBe("chunked");
    expect(await count("SELECT count(*)::text n FROM knowledge_chunks")).toBe(2); // text untouched
    await seedPersonalVectors();
    await clearVectors("all");
    expect(await count("SELECT count(*)::text n FROM embeddings")).toBe(0);
    expect(await count("SELECT count(*)::text n FROM embedding_cache")).toBe(0);
  });

  it("routes validate scope and report counts", async () => {
    await seedKnowledge();
    expect((await clearRoute(await req("POST", "/api/data/clear-vectors", { scope: "bogus" }))).status).toBe(422);
    const r = await clearRoute(await req("POST", "/api/data/clear-vectors", { scope: "knowledge" }));
    expect(await r.json()).toEqual({ cleared: 2 });
  });

  it("rebuild degrades to warnings (not a crash) when the embedding service is unavailable", async () => {
    await seedPersonal();
    const r = await rebuildEmbeddings("personal");
    expect(r.warnings.length).toBeGreaterThan(0);
    const res = await rebuildRoute(await req("POST", "/api/data/rebuild-embeddings", { scope: "personal" }));
    expect(res.status).toBe(200);
  });
});

describe("backup & stats", () => {
  it("creates a timestamped backup zip, lists it and prunes beyond the retention limit", async () => {
    await seedPersonal();
    const dir = dataPaths().backups;
    for (let i = 0; i < BACKUP_RETENTION + 3; i++) {
      const f = path.join(dir, `project-wellbeing-backup-2020-01-${String(i + 1).padStart(2, "0")}T00-00-00-000Z.zip`);
      fs.writeFileSync(f, "old");
      fs.utimesSync(f, new Date(2020, 0, i + 1), new Date(2020, 0, i + 1));
    }
    const b = await createBackup();
    expect(fs.existsSync(b.path)).toBe(true);
    const zip = await JSZip.loadAsync(fs.readFileSync(b.path));
    expect(Object.keys(zip.files)).toContain("metadata/export.json");
    const list = await listBackups();
    expect(list).toHaveLength(BACKUP_RETENTION);
    expect(list[0].name).toBe(b.name);
    expect(b.pruned).toBe(4);
    const r = await backupRoute(await req("POST", "/api/data/backup"));
    expect(r.status).toBe(200);
    const l = (await (await backupsRoute(await req("GET", "/api/data/backups"))).json()) as { backups: unknown[] };
    expect(l.backups.length).toBeLessThanOrEqual(BACKUP_RETENTION);
  });

  it("reports stats", async () => {
    await seedPersonal();
    await seedKnowledge();
    fs.writeFileSync(path.join(dataPaths().uploads, "a.txt"), "12345");
    const s = await dataStats();
    expect(s).toMatchObject({ conversations: 2, messages: 3, memories: 1, knowledgeSources: 2, chunks: 2, uploadsBytes: 5 });
    const res = await statsRoute(await req("GET", "/api/data/stats"));
    expect((await res.json()).conversations).toBe(2);
  });
});

describe("export / import routes", () => {
  it("GET /api/export streams a valid zip with attachment headers; POST /api/import validates input", async () => {
    await seedPersonal();
    const res = await exportRoute(await req("GET", "/api/export"));
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toContain("project-wellbeing-export.zip");
    const buf = Buffer.from(await res.arrayBuffer());
    const zip = await JSZip.loadAsync(buf);
    expect(Object.keys(zip.files)).toContain(`conversations/${ids.conv}.json`);

    const form = new FormData();
    form.set("file", new File([buf], "x.zip", { type: "application/zip" }));
    const { NextRequest } = await import("next/server");
    const ok = await importRoute(new NextRequest("http://localhost/api/import", { method: "POST", body: form, headers: { "x-forwarded-for": "7.7.7.1" } }));
    if (ok.status !== 200) console.error("IMPORT ERR", await ok.clone().text());
    expect(ok.status).toBe(200);
    expect((await ok.json()).imported.conversations).toBe(0); // already present → idempotent

    const bad = new FormData();
    bad.set("file", new File([Buffer.from("hello")], "x.txt"));
    expect((await importRoute(new NextRequest("http://localhost/api/import", { method: "POST", body: bad, headers: { "x-forwarded-for": "7.7.7.2" } }))).status).toBe(415);
    const fake = new FormData();
    fake.set("file", new File([Buffer.from("not really a zip")], "x.zip"));
    expect((await importRoute(new NextRequest("http://localhost/api/import", { method: "POST", body: fake, headers: { "x-forwarded-for": "7.7.7.3" } }))).status).toBe(415);
    expect((await importRoute(new NextRequest("http://localhost/api/import", { method: "POST", body: new FormData(), headers: { "x-forwarded-for": "7.7.7.4" } }))).status).toBe(400);
  });

  it("blocks cross-origin writes (CSRF) on data routes", async () => {
    const r = await clearRoute(await req("POST", "/api/data/clear-vectors", { scope: "all" }, { origin: "http://evil.example", host: "localhost" }));
    expect(r.status).toBe(403);
  });
});

describe("global search", () => {
  it("searches conversations, memories, context and knowledge (lexical path)", async () => {
    await seedPersonal();
    await seedKnowledge();
    const r = await globalSearch("bakery", ["conversations", "memories", "context", "knowledge"], 10);
    expect((await globalSearch("bakery", ["conversations"], 10)).conversations.map((c) => c.id)).toContain(ids.conv);
    const conv = (await globalSearch("bakery", ["conversations"], 10)).conversations[0];
    expect(conv.snippet.length).toBeGreaterThan(0);
    expect(conv.snippet).not.toMatch(/[\u0001\u0002]/);
    expect(r.memories.map((m) => m.id)).toContain(ids.mem2);
    expect(r.context.map((c) => c.slug)).toContain("career");
    const k = await globalSearch("team records observations", ["knowledge"], 5);
    expect(k.knowledge.map((h) => h.chunkId)).toContain(kids.pubChunk);
    expect((await globalSearch("zzzqqqxxx", undefined, 5)).conversations).toEqual([]);
  });

  it("handles hostile input safely (SQL metacharacters, LIKE wildcards, huge/empty queries)", async () => {
    await seedPersonal();
    for (const q of ["'; DROP TABLE conversations; --", "100%", "a_b", "\\", "(((", "!!!", "&|:*"]) {
      await expect(globalSearch(q, undefined, 5)).resolves.toBeTruthy();
    }
    expect(await count("SELECT count(*)::text n FROM conversations")).toBe(2);
    expect((await searchRoute(await req("GET", "/api/search"))).status).toBe(422);
    expect((await searchRoute(await req("GET", `/api/search?q=${"a".repeat(400)}`))).status).toBe(422);
    expect((await searchRoute(await req("GET", "/api/search?q=x&types=secrets"))).status).toBe(422);
    const ok = await searchRoute(await req("GET", "/api/search?q=sleep&types=conversations"));
    expect((await ok.json()).conversations[0].id).toBe(ids.conv2);
    void LOCAL_USER_ID;
    void query;
  });
});
