import JSZip from "jszip";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetEnvCache } from "@/server/config";
import { closePool, pool, query, queryOne, queryRows } from "@/server/db";
import { buildExportZip, createBackup, exportToBuffer, importExportZip, listBackups } from "@/server/data";
import { runMaintenance, runStartupChecks } from "@/server/maintenance";
import { retrieveMemories } from "@/server/memory/retrieve";
import { GET as healthGET } from "@/app/api/health/route";
import { NextRequest } from "next/server";
import { ids, seedPersonal, useOfflineAI, wipeAll } from "./data-helpers";

beforeAll(() => useOfflineAI(""));
beforeEach(wipeAll);
afterAll(async () => {
  await wipeAll();
  await closePool();
});

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  resetEnvCache();
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetEnvCache();
  }
}
const vec = () => `[${Array.from({ length: 1536 }, () => 0.02).join(",")}]`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("H. disk-space guards", () => {
  it("backup and import refuse (507 disk_full) when the disk is below the floor; export of the same data works when not", async () => {
    await seedPersonal();
    const zip = await exportToBuffer();
    await withEnv({ MIN_FREE_DISK_MB: "999999999" }, async () => {
      await expect(createBackup()).rejects.toMatchObject({ code: "disk_full", status: 507, message: expect.stringMatching(/free some space/i) });
      await expect(importExportZip(zip)).rejects.toMatchObject({ code: "disk_full" });
      const res = await healthGET(new NextRequest("http://localhost/api/health"));
      const body = await res.json();
      expect(body.disk).toMatchObject({ level: "critical" });
    });
    const ok = await createBackup();
    expect(ok.bytes).toBeGreaterThan(0);
    const body = await (await healthGET(new NextRequest("http://localhost/api/health"))).json();
    expect(["ok", "low"]).toContain(body.disk.level);
    expect(body.openaiConfigured).toBe(false); // K: no key ⇒ reported, app still healthy
    expect(body.db).toBe(true);
  });

  it("backup retention honours BACKUP_KEEP", async () => {
    await seedPersonal();
    await withEnv({ BACKUP_KEEP: "2" }, async () => {
      for (let i = 0; i < 4; i++) {
        await createBackup();
        await sleep(15);
      }
      expect(await listBackups()).toHaveLength(2);
    });
  });
});

describe("H. export is a consistent snapshot even while the app keeps writing", () => {
  it("every memory event in the archive belongs to a memory in the same archive (8 exports under a hot writer)", async () => {
    await seedPersonal();
    let stop = false;
    let n = 0;
    let ready!: () => void;
    const warmedUp = new Promise<void>((resolve) => { ready = resolve; });
    const writer = (async () => {
      while (!stop) {
        n++;
        const m = await pool().query<{ id: string }>(
          "INSERT INTO memories (type, kind, content, status, user_confirmed) VALUES ('semantic','FACT',$1,'active',true) RETURNING id",
          [`hot writer memory number ${n}`],
        );
        await pool().query("INSERT INTO memory_events (memory_id, event_type, reason) VALUES ($1,'created','hot')", [m.rows[0].id]);
        if (n === 21) ready();
      }
    })();
    try {
      // Synchronise the writer instead of assuming eight fast exports take >20 writes.
      await Promise.race([warmedUp, writer]);
      for (let i = 0; i < 8; i++) {
        const { zip, counts } = await buildExportZip();
        const memories = JSON.parse(await zip.file("memories/memories.json")!.async("string")) as Array<{ id: string }>;
        const events = JSON.parse(await zip.file("memories/memory_events.json")!.async("string")) as Array<{ memory_id: string }>;
        const have = new Set(memories.map((m) => m.id));
        expect(events.every((e) => have.has(e.memory_id))).toBe(true);
        expect(counts.memories).toBe(memories.length);
        expect(counts.memoryEvents).toBe(events.length);
      }
    } finally {
      stop = true;
      await writer;
    }
    expect(n).toBeGreaterThan(20); // the writer really was busy
  }, 60_000);
});

describe("H. import into a database that already has overlapping data", () => {
  it("a memory whose text already exists under another id is skipped, not a failed import", async () => {
    await seedPersonal();
    const zip = await exportToBuffer();
    await wipeAll();
    // the user already created the same live fact by hand (different id) before importing
    await query("INSERT INTO memories (type, kind, content, status, user_confirmed) VALUES ('semantic','GOAL','User postponed the bakery until 2028','active',true)");
    const res = await importExportZip(zip);
    expect(res.imported.conversations).toBe(2);
    const live = await queryRows("SELECT 1 FROM memories WHERE status = 'active' AND lower(content) = lower('User postponed the bakery until 2028')");
    expect(live).toHaveLength(1);
    // importing the same archive again is a no-op
    const again = await importExportZip(zip);
    expect(again.imported.conversations).toBe(0);
    expect(again.imported.messages).toBe(0);
  });

  it("rejects a zip-bomb-shaped archive before inflating it", async () => {
    const z = new JSZip();
    z.file("metadata/export.json", "{}");
    z.file("conversations/x.json", Buffer.alloc(30 * 1024 * 1024, 0));
    const buf = await z.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 9 } });
    await expect(importExportZip(buf)).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(/bomb/i) });
  });
});

describe("H. maintenance never touches user content", () => {
  it("prunes old diagnostics and the embedding cache, removes orphan vectors, disables expired memories — idempotently", async () => {
    await seedPersonal();
    // old + recent diagnostics
    for (const t of ["retrieval_logs", "tool_calls", "web_research_logs"]) {
      const col = t === "retrieval_logs" ? "query" : t === "tool_calls" ? "tool_name" : "query";
      await query(`INSERT INTO ${t} (${col}, created_at) VALUES ('old', now() - interval '200 days'), ('old2', now() - interval '120 days'), ('recent', now())`);
    }
    // embedding cache over its cap
    for (let i = 0; i < 6; i++) await query("INSERT INTO embedding_cache (content_hash, model, embedding, created_at) VALUES ($1,'m',$2::vector, now() - ($3 || ' minutes')::interval)", [`h${i}`, vec(), String(60 - i)]);
    // orphan vector (owner row does not exist) + a legitimate one
    await query("INSERT INTO embeddings (owner_type, owner_id, content_hash, model, embedding) VALUES ('memory', gen_random_uuid(), 'x', 'm', $1::vector)", [vec()]);
    await query("INSERT INTO embeddings (owner_type, owner_id, content_hash, model, embedding) VALUES ('memory', $1, 'y', 'm', $2::vector)", [ids.mem2, vec()]);
    // temporary memories: one expired, one still valid
    await query("INSERT INTO memories (type, kind, content, status, expires_at, permanence) VALUES ('semantic','TEMPORARY_STATE','Exam stress this week','active', now() - interval '1 day','temporary'), ('semantic','TEMPORARY_STATE','Travelling next month','active', now() + interval '20 days','temporary')");

    const counts = async () => ({
      conversations: (await queryOne<{ n: string }>("SELECT count(*)::text n FROM conversations"))!.n,
      messages: (await queryOne<{ n: string }>("SELECT count(*)::text n FROM messages"))!.n,
      memories: (await queryOne<{ n: string }>("SELECT count(*)::text n FROM memories"))!.n,
    });
    const before = await counts();

    const dry = await withEnv({ MAX_EMBEDDING_CACHE_ROWS: "3" }, () => runMaintenance({ dryRun: true }));
    expect(dry).toMatchObject({ dryRun: true, expiredMemories: 1, orphanEmbeddingsRemoved: 1, embeddingCachePruned: 3 });
    expect(dry.prunedLogs).toEqual({ retrieval_logs: 2, tool_calls: 2, web_research_logs: 2 });
    expect((await queryOne<{ n: string }>("SELECT count(*)::text n FROM retrieval_logs"))!.n).toBe("3"); // dry run changed nothing

    const real = await withEnv({ MAX_EMBEDDING_CACHE_ROWS: "3" }, () => runMaintenance());
    expect(real).toMatchObject({ expiredMemories: 1, orphanEmbeddingsRemoved: 1, embeddingCachePruned: 3 });
    expect((await queryOne<{ n: string }>("SELECT count(*)::text n FROM retrieval_logs"))!.n).toBe("1");
    expect((await queryRows<{ content_hash: string }>("SELECT content_hash FROM embedding_cache ORDER BY created_at DESC")).map((r) => r.content_hash)).toEqual(["h5", "h4", "h3"]); // newest kept
    expect(await queryOne("SELECT 1 FROM embeddings WHERE content_hash = 'y'")).not.toBeNull();
    const expired = await queryOne<{ status: string }>("SELECT status FROM memories WHERE content = 'Exam stress this week'");
    expect(expired!.status).toBe("disabled"); // disabled (re-enable-able), never deleted
    expect(await queryOne("SELECT 1 FROM memory_events e JOIN memories m ON m.id = e.memory_id WHERE m.content = 'Exam stress this week' AND e.event_type = 'expired'")).not.toBeNull();
    expect((await queryOne<{ status: string }>("SELECT status FROM memories WHERE content = 'Travelling next month'"))!.status).toBe("active");

    // user content untouched (only the two extra memories were added by this test)
    const after = await counts();
    expect(after.conversations).toBe(before.conversations);
    expect(after.messages).toBe(before.messages);
    expect(after.memories).toBe(before.memories);

    // idempotent
    const again = await withEnv({ MAX_EMBEDDING_CACHE_ROWS: "3" }, () => runMaintenance());
    expect(again).toMatchObject({ expiredMemories: 0, orphanEmbeddingsRemoved: 0, embeddingCachePruned: 0, prunedLogs: { retrieval_logs: 0, tool_calls: 0, web_research_logs: 0 } });
  });

  it("expired temporary memories are never injected into answers, even before maintenance runs", async () => {
    await query("INSERT INTO memories (type, kind, content, status, expires_at, permanence) VALUES ('semantic','TEMPORARY_STATE','Rhubarb exam stress this week','active', now() - interval '1 day','temporary'), ('semantic','TEMPORARY_STATE','Rhubarb holiday next month','active', now() + interval '20 days','temporary')");
    const hits = await retrieveMemories({ query: "rhubarb", limit: 10 }); // offline AI ⇒ keyword retrieval
    const texts = hits.map((h) => h.content);
    expect(texts).toContain("Rhubarb holiday next month");
    expect(texts).not.toContain("Rhubarb exam stress this week");
  });

  it("startup checks heal replies left 'streaming' by a crash, immediately", async () => {
    await seedPersonal();
    await query("INSERT INTO messages (conversation_id, role, content, status) VALUES ($1,'assistant','half an ans','streaming')", [ids.conv]);
    const r = await runStartupChecks();
    expect(r.healedStreaming).toBe(1);
    expect((await queryOne<{ status: string; content: string }>("SELECT status, content FROM messages WHERE content = 'half an ans'"))!.status).toBe("error");
  });
});
