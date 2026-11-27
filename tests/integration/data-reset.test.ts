import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dataPaths } from "@/server/config";
import { closePool, query, queryOne } from "@/server/db";
import { resetPersonalData, RESET_CONFIRMATION } from "@/server/data";
import { POST as resetRoute } from "@/app/api/data/reset/route";
import { ids, kids, req, seedKnowledge, seedPersonal, seedPersonalVectors, useOfflineAI, wipeAll } from "./data-helpers";

const count = async (sql: string) => Number((await queryOne<{ n: string }>(sql))!.n);

function seedFiles() {
  const p = dataPaths();
  const files = [path.join(p.uploads, "private.pdf"), path.join(p.context, "career.md"), path.join(p.exports, "old-export.zip"), path.join(p.backups, "project-wellbeing-backup-2026-01-01T00-00-00-000Z.zip"), path.join(p.knowledge, "raw.txt")];
  for (const f of files) fs.writeFileSync(f, "x");
  return files;
}

beforeAll(() => useOfflineAI(""));
beforeEach(wipeAll);
afterAll(async () => {
  await wipeAll();
  await closePool();
});

describe("privacy reset", () => {
  it("refuses without the exact confirmation phrase (service and HTTP)", async () => {
    await seedPersonal();
    await expect(resetPersonalData({ confirm: "delete all personal data" })).rejects.toThrow(/exactly/);
    await expect(resetPersonalData({ confirm: "" })).rejects.toThrow();
    for (const body of [{}, { confirm: "yes" }, { confirm: "delete all personal data" }, { confirm: RESET_CONFIRMATION + " " }]) {
      const res = await resetRoute(await req("POST", "/api/data/reset", body));
      expect(res.status).toBe(422);
    }
    expect(await count("SELECT count(*)::text n FROM conversations")).toBe(2); // nothing was deleted
  });

  it("deletes personal data, private documents, vectors and files; keeps public knowledge and app settings", async () => {
    await seedPersonal();
    await seedKnowledge();
    await seedPersonalVectors();
    const files = seedFiles();

    const res = await resetRoute(await req("POST", "/api/data/reset", { confirm: RESET_CONFIRMATION }));
    expect(res.status).toBe(200);
    const { deleted } = (await res.json()) as { deleted: Record<string, number> };
    expect(deleted).toMatchObject({ conversations: 2, messages: 3, memories: 2, goals: 1, feedback: 1, conversation_summaries: 1, private_knowledge_sources: 1 });
    expect(deleted.personal_embeddings).toBe(3);
    expect(deleted.embedding_cache).toBe(1);

    for (const t of ["conversations", "messages", "memories", "memory_events", "goals", "feedback", "conversation_summaries", "embedding_cache"]) {
      expect(await count(`SELECT count(*)::text n FROM ${t}`), t).toBe(0);
    }
    // context docs are recreated blank (templates) by ensureContextDocs — none of the user's text may remain
    expect(await count("SELECT count(*)::text n FROM life_context_documents WHERE content ILIKE '%bakery%'")).toBe(0);
    expect(await count("SELECT count(*)::text n FROM life_context_versions WHERE content ILIKE '%bakery%'")).toBe(0);
    // private knowledge gone (source, chunk, vector); public knowledge intact
    expect(await count(`SELECT count(*)::text n FROM knowledge_sources WHERE id = '${kids.privSource}'`)).toBe(0);
    expect(await count(`SELECT count(*)::text n FROM knowledge_chunks WHERE id = '${kids.privChunk}'`)).toBe(0);
    expect(await count(`SELECT count(*)::text n FROM embeddings WHERE owner_id = '${kids.privChunk}'`)).toBe(0);
    expect(await count(`SELECT count(*)::text n FROM knowledge_sources WHERE id = '${kids.pubSource}'`)).toBe(1);
    expect(await count(`SELECT count(*)::text n FROM embeddings WHERE owner_id = '${kids.pubChunk}'`)).toBe(1);
    // settings survive, advice/prompt overrides/other prefs reset
    const prefs = await query<{ key: string }>("SELECT key FROM preferences ORDER BY key");
    expect(prefs.rows.map((r) => r.key)).toEqual(["settings"]);
    // personal files gone, public knowledge files kept
    for (const f of [files[0], files[2], files[3]]) expect(fs.existsSync(f), f).toBe(false);
    // context markdown is re-created as a blank template — the old content must be gone
    expect(fs.existsSync(files[1]) ? fs.readFileSync(files[1], "utf8") : "").not.toBe("x");
    expect(fs.existsSync(files[4])).toBe(true);
    // the fixed local user row is untouched
    expect(await count("SELECT count(*)::text n FROM users")).toBe(1);
    void ids;
  });

  it("keeps backups when asked and wipes public knowledge when includeKnowledge", async () => {
    await seedKnowledge();
    const files = seedFiles();
    await resetPersonalData({ confirm: RESET_CONFIRMATION, includeKnowledge: true, keepBackups: true });
    expect(await count("SELECT count(*)::text n FROM knowledge_sources")).toBe(0);
    expect(await count("SELECT count(*)::text n FROM knowledge_chunks")).toBe(0);
    expect(await count("SELECT count(*)::text n FROM embeddings")).toBe(0);
    expect(fs.existsSync(files[3])).toBe(true); // backup kept
    expect(fs.existsSync(files[4])).toBe(false); // downloaded knowledge removed
  });

  it("serialises concurrent resets", async () => {
    const results = await Promise.allSettled([resetPersonalData({ confirm: RESET_CONFIRMATION }), resetPersonalData({ confirm: RESET_CONFIRMATION })]);
    expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
  });

  it("is rate limited", async () => {
    const same = { "x-forwarded-for": "9.9.9.9" };
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await resetRoute(await req("POST", "/api/data/reset", { confirm: "no" }, same))).status);
    expect(codes).toContain(429);
  });
});
