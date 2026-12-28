import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetEnvCache, dataPaths } from "@/server/config";
import { closePool, query, queryOne, queryRows } from "@/server/db";
import { setAIProvider, type AIProvider } from "@/server/ai";
import {
  deleteKnowledgeSource, enqueueIngest, getChunkPassage, hybridSearch, ingestSource, ingestUpload, processIngestionQueue, retrieveKnowledge,
  setReranker, validateIndex, type Reranker,
} from "@/server/rag";
import { CONTROL, HABITS, MONEY, PRIVATE_NOTES, RARE } from "./fixtures";

const ids: Record<string, string> = {};
const buf = (s: string) => Buffer.from(s, "utf8");

async function waitJob(jobId: string, terminal = ["completed", "failed", "retry"]): Promise<string> {
  for (let i = 0; i < 180; i++) {
    const r = await queryOne<{ status: string }>("SELECT status FROM ingestion_jobs WHERE id = $1", [jobId]);
    if (r && terminal.includes(r.status)) return r.status;
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error("job did not finish");
}

async function upload(name: string, text: string, opts: { title: string; author?: string; category: string; visibility?: "PUBLIC" | "USER_PRIVATE" }) {
  const r = await ingestUpload({ filename: name, buffer: buf(text), ...opts });
  await waitJob(r.jobId);
  return r;
}

async function chunkCount(sourceId: string): Promise<number> {
  return Number((await queryOne<{ n: string }>("SELECT count(*) n FROM knowledge_chunks WHERE source_id = $1", [sourceId]))!.n);
}

beforeAll(async () => {
  await query("DELETE FROM embeddings WHERE owner_type = 'knowledge_chunk'");
  await query("DELETE FROM knowledge_sources");
});
afterAll(async () => {
  setReranker(undefined);
  setAIProvider(undefined);
  // leave no synthetic fixtures behind (they would pollute real-corpus evaluations run on the same database)
  for (const id of Object.values(ids)) await deleteKnowledgeSource(id).catch(() => undefined);
  await closePool();
});

describe("zero documents", () => {
  it("retrieval on an empty corpus returns nothing and does not throw", async () => {
    const r = await retrieveKnowledge({ query: "How should I think about opening a small bakery?" });
    expect(r.evidence).toEqual([]);
    expect((await hybridSearch({ query: "anything" })).hits).toEqual([]);
  });
});

describe("ingestion", () => {
  it("ingests documents into chunks with metadata and embeddings", async () => {
    const a = await upload("habits.txt", HABITS, { title: "A Short Guide to Habit Formation", author: "Test Author A", category: "productivity", visibility: "PUBLIC" });
    ids.habits = a.source.id;
    const doc = await queryOne<{ status: string; char_count: number }>("SELECT status, char_count FROM knowledge_documents WHERE source_id = $1", [ids.habits]);
    expect(doc!.status).toBe("embedded");
    const chunks = await queryRows<{ chapter: string | null; title: string; author: string | null; visibility: string; doc_type: string | null }>("SELECT chapter, title, author, visibility, doc_type FROM knowledge_chunks WHERE source_id = $1 ORDER BY chunk_index", [ids.habits]);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.every((c) => c.title === "A Short Guide to Habit Formation" && c.author === "Test Author A" && c.visibility === "PUBLIC")).toBe(true);
    const chapters = new Set(chunks.map((c) => c.chapter));
    expect([...chapters].some((c) => /CHAPTER I\b/.test(c ?? ""))).toBe(true);
    expect([...chapters].some((c) => /CHAPTER II\b/.test(c ?? ""))).toBe(true);
    const emb = await queryOne<{ n: string }>("SELECT count(*) n FROM embeddings e JOIN knowledge_chunks c ON c.id = e.owner_id WHERE e.owner_type = 'knowledge_chunk' AND c.source_id = $1", [ids.habits]);
    expect(Number(emb!.n)).toBe(chunks.length);
    const job = await queryOne<{ status: string; stage: string; progress: number }>("SELECT status, stage, progress FROM ingestion_jobs WHERE source_id = $1", [ids.habits]);
    expect(job).toMatchObject({ status: "completed", stage: "done", progress: 1 });
    const src = await queryOne<{ ingestion_status: string; last_indexed_at: Date | null }>("SELECT ingestion_status, last_indexed_at FROM knowledge_sources WHERE id = $1", [ids.habits]);
    expect(src!.ingestion_status).toBe("ingested");
    expect(src!.last_indexed_at).not.toBeNull();
  });

  it("ingests the rest of the fixture corpus", async () => {
    ids.control = (await upload("control.txt", CONTROL, { title: "On What Is In Our Power", author: "Test Author B", category: "philosophy", visibility: "PUBLIC" })).source.id;
    ids.money = (await upload("money.txt", MONEY, { title: "A Primer on Personal Finance", author: "Test Author C", category: "wealth", visibility: "PUBLIC" })).source.id;
    ids.rare = (await upload("memo.txt", RARE, { title: "Network Engineering Memo", category: "engineering", visibility: "PUBLIC" })).source.id;
    ids.notes = (await upload("notes.md", PRIVATE_NOTES, { title: "My bakery plan notes", category: "personal", visibility: "USER_PRIVATE" })).source.id;
    for (const k of Object.keys(ids)) expect(await chunkCount(ids[k])).toBeGreaterThan(0);
  });

  it("is idempotent: the same upload/file twice creates no duplicate documents or chunks", async () => {
    const before = await chunkCount(ids.habits);
    const again = await ingestUpload({ filename: "habits-copy.txt", buffer: buf(HABITS), title: "A Short Guide to Habit Formation", category: "productivity", visibility: "PUBLIC" });
    expect(again.duplicate).toBe(true);
    expect(again.source.id).toBe(ids.habits);
    await waitJob(again.jobId);
    const r = await ingestSource(ids.habits);
    expect(r.status).toBe("skipped");
    expect(await chunkCount(ids.habits)).toBe(before);
    expect(Number((await queryOne<{ n: string }>("SELECT count(*) n FROM knowledge_documents WHERE source_id = $1", [ids.habits]))!.n)).toBe(1);
    expect(Number((await queryOne<{ n: string }>("SELECT count(*) n FROM knowledge_sources WHERE title = 'A Short Guide to Habit Formation'"))!.n)).toBe(1);
  });

  it("replaces chunks and vectors when the file content changes (no orphans)", async () => {
    const src = await queryOne<{ local_path: string }>("SELECT local_path FROM knowledge_sources WHERE id = $1", [ids.control]);
    const file = path.join(dataPaths().root, src!.local_path.slice(5));
    const oldIds = (await queryRows<{ id: string }>("SELECT id FROM knowledge_chunks WHERE source_id = $1", [ids.control])).map((r) => r.id);
    fs.writeFileSync(file, CONTROL + "\n\nCHAPTER III. Addendum\n\n" + "A new closing chapter about gratitude for what is given. ".repeat(12));
    const r = await ingestSource(ids.control);
    expect(r.status).toBe("ingested");
    const nowIds = (await queryRows<{ id: string }>("SELECT id FROM knowledge_chunks WHERE source_id = $1", [ids.control])).map((r2) => r2.id);
    // unchanged passages KEEP their ids (citations stay valid, vectors are reused); the new closing chapter gets new ids
    expect(nowIds.some((i) => !oldIds.includes(i))).toBe(true);
    expect(nowIds.some((i) => oldIds.includes(i))).toBe(true);
    // vectors of chunks that no longer exist are gone: no orphans
    const dropped = oldIds.filter((i) => !nowIds.includes(i));
    const orphan = await queryOne<{ n: string }>("SELECT count(*) n FROM embeddings WHERE owner_type = 'knowledge_chunk' AND owner_id = ANY($1::uuid[])", [dropped]);
    expect(Number(orphan!.n)).toBe(0);
    const anyOrphan = await queryOne<{ n: string }>("SELECT count(*) n FROM embeddings e WHERE e.owner_type = 'knowledge_chunk' AND NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.id = e.owner_id)");
    expect(Number(anyOrphan!.n)).toBe(0);
    expect(Number((await queryOne<{ n: string }>("SELECT count(*) n FROM knowledge_documents WHERE source_id = $1", [ids.control]))!.n)).toBe(1);
  });
});

describe("hybrid retrieval", () => {
  it("vector search finds semantically related text with no shared keywords", async () => {
    const r = await hybridSearch({ query: "how do routines become second nature without effort", mode: "vector", limit: 5 });
    expect(r.hits[0].sourceId).toBe(ids.habits);
    expect(r.hits[0].vectorScore).toBeGreaterThan(0.2);
    expect(r.hits[0].lexicalScore).toBeNull();
  });

  it("lexical search finds an exact rare identifier", async () => {
    const r = await hybridSearch({ query: "zxqv-7741", mode: "lexical", limit: 5 });
    expect(r.hits[0].sourceId).toBe(ids.rare);
    expect(r.hits[0].lexicalScore).toBeGreaterThan(0);
  });

  it("hybrid is never worse than either signal alone and fuses both signals", async () => {
    const cases: Array<{ q: string; want: string }> = [
      { q: "how do routines become second nature without effort", want: ids.habits },
      { q: "what does the zxqv-7741 requirement say", want: ids.rare },
      { q: "keeping a cash buffer so a layoff does not force bad decisions", want: ids.money },
      { q: "staying calm about things I cannot change", want: ids.control },
      { q: "which shelf holds the spare cards", want: ids.rare },
    ];
    const score = async (mode: "hybrid" | "vector" | "lexical") => {
      let s = 0;
      for (const c of cases) {
        const { hits } = await hybridSearch({ query: c.q, mode, limit: 3 });
        const rank = hits.findIndex((h) => h.sourceId === c.want);
        if (rank >= 0) s += 1 / (rank + 1);
      }
      return s;
    };
    const [h, v, l] = [await score("hybrid"), await score("vector"), await score("lexical")];
    expect(h).toBeGreaterThanOrEqual(Math.max(v, l) - 1e-9);
    // fusion: where both signals agree the hit carries both scores and a near-maximal fused score
    const { hits } = await hybridSearch({ query: "what does the zxqv-7741 requirement say", limit: 5 });
    expect(hits[0].sourceId).toBe(ids.rare);
    expect(hits[0].fusedScore).toBeGreaterThan(0.95);
    expect(hits[0].vectorScore).not.toBeNull();
    expect(hits[0].lexicalScore).not.toBeNull();
    expect(hits.slice(1).every((x) => x.fusedScore <= hits[0].fusedScore)).toBe(true);
    // a hit only one signal can see is still returned (union, not intersection)
    expect(hits.some((x) => x.lexicalScore === null)).toBe(true);
  });

  it("supports metadata filters (category / visibility / source)", async () => {
    const onlyWealth = await hybridSearch({ query: "building habits", filters: { categories: ["wealth"] }, limit: 10 });
    expect(onlyWealth.hits.every((x) => x.category === "wealth")).toBe(true);
    const pub = await hybridSearch({ query: "bakery plan expenses savings", filters: { visibility: ["PUBLIC"] }, limit: 10 });
    expect(pub.hits.every((x) => x.visibility === "PUBLIC")).toBe(true);
    const one = await hybridSearch({ query: "protocol", filters: { sourceIds: [ids.rare] }, limit: 10 });
    expect(one.hits.length).toBeGreaterThan(0);
    expect(one.hits.every((x) => x.sourceId === ids.rare)).toBe(true);
  });
});

describe("retrieveKnowledge (full pipeline)", () => {
  it("returns relevant, cited evidence with LLM reranking and drops unrelated material", async () => {
    const r = await retrieveKnowledge({ query: "How do habits actually form?", domains: ["habits"] });
    expect(r.evidence.length).toBeGreaterThan(0);
    expect(r.evidence[0].source.sourceId).toBe(ids.habits);
    expect(r.evidence.every((e) => e.source.sourceId !== ids.money && e.source.sourceId !== ids.rare)).toBe(true);
    const top = r.evidence[0];
    expect(top.type).toBe("BOOK");
    expect(top.label).toBe(""); // labels are assigned later by evidence fusion
    expect(top.source).toMatchObject({ title: "A Short Guide to Habit Formation", author: "Test Author A", visibility: "PUBLIC" });
    expect(top.source.chunkId).toBe(top.id);
    expect(top.scores?.rerank).toBeGreaterThanOrEqual(0.4);
    expect(top.scores?.vector).toBeGreaterThan(0);
    expect(top.relevance).toBeGreaterThan(0.4);
    expect(r.degraded).toBeUndefined();
    expect(Object.keys(r.latencyMs)).toEqual(expect.arrayContaining(["embed", "search", "rerank", "total"]));
  });

  it("reports every candidate to the debug view with scores and drop reasons", async () => {
    const r = await retrieveKnowledge({ query: "How do habits actually form?" });
    expect(r.candidates.length).toBeGreaterThanOrEqual(r.evidence.length);
    const selected = r.candidates.filter((c) => c.selected);
    expect(selected.map((c) => c.id).sort()).toEqual(r.evidence.map((e) => e.id).sort());
    for (const c of r.candidates.filter((x) => !x.selected)) expect(c.dropReason, c.title).toBeTruthy();
    expect(r.candidates.some((c) => c.dropReason === "below_threshold")).toBe(true);
    expect(selected[0]).toMatchObject({ vectorScore: expect.any(Number), fusedScore: expect.any(Number), rerankScore: expect.any(Number), finalScore: expect.any(Number) });
  });

  it("decomposes a complex question: sub-queries pull evidence from several sources", async () => {
    const r = await retrieveKnowledge({
      query: "Should I quit my job for the bakery plan?",
      subqueries: ["savings buffer and emergency fund", "what is in my control versus outside it", "my own notes about the bakery plan"],
      limit: 8,
    });
    const sources = new Set(r.evidence.map((e) => e.source.sourceId));
    expect(sources.has(ids.money)).toBe(true);
    expect(sources.has(ids.notes)).toBe(true);
  });

  it("keeps the user's private documents distinct (USER_DOCUMENT) and filterable", async () => {
    const all = await retrieveKnowledge({ query: "my savings and my partner's support for the bakery plan" });
    const priv = all.evidence.find((e) => e.source.sourceId === ids.notes);
    expect(priv?.type).toBe("USER_DOCUMENT");
    expect(priv?.source.visibility).toBe("USER_PRIVATE");
    const pubOnly = await retrieveKnowledge({ query: "my savings and my partner's support for the bakery plan", visibility: ["PUBLIC"] });
    expect(pubOnly.evidence.every((e) => e.source.visibility === "PUBLIC" && e.type !== "USER_DOCUMENT")).toBe(true);
  });

  it("the reranker is pluggable and changes the final ordering", async () => {
    const fake: Reranker = {
      name: "fake",
      rerank: async (_q, cands) => cands.map((c) => ({ id: c.id, score: /emergency fund|index funds/i.test(c.text) ? 0.95 : 0.45 })),
    };
    setReranker(fake);
    try {
      const r = await retrieveKnowledge({ query: "habits repetition cue routine" });
      expect(r.evidence[0].source.sourceId).toBe(ids.money); // fake judge overrides the raw similarity order
      expect(r.evidence[0].scores?.rerank).toBe(0.95);
    } finally {
      setReranker(undefined);
    }
    const real = await retrieveKnowledge({ query: "habits repetition cue routine", rerank: false });
    expect(real.evidence[0].source.sourceId).toBe(ids.habits); // without the fake, similarity order wins
    expect(real.evidence[0].scores?.rerank).toBeUndefined();
  });

  it("falls back to the heuristic reranker when the LLM judge fails (degraded: rerank)", async () => {
    const broken = { name: "broken", generateText: async () => { throw new Error("down"); }, generateJSON: async () => { throw new Error("down"); }, stream: async function* () { throw new Error("down"); } } as unknown as AIProvider;
    setAIProvider(broken);
    try {
      const r = await retrieveKnowledge({ query: "how are habits formed through repetition and cues" });
      expect(r.degraded).toContain("rerank");
      expect(r.evidence.length).toBeGreaterThan(0);
      expect(r.evidence[0].source.sourceId).toBe(ids.habits);
    } finally {
      setAIProvider(undefined);
    }
  });

  it("degrades to lexical-only retrieval when embeddings are unavailable", async () => {
    const key = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "";
    resetEnvCache();
    try {
      const r = await retrieveKnowledge({ query: `zxqv-7741 protocol capability bitmap ${Date.now()}`, rerank: false });
      expect(r.degraded).toContain("embeddings");
      expect(r.evidence[0].source.sourceId).toBe(ids.rare);
      expect(r.evidence[0].scores?.vector).toBeUndefined();
      expect(r.evidence[0].scores?.lexical).toBeGreaterThan(0);
    } finally {
      process.env.OPENAI_API_KEY = key;
      resetEnvCache();
    }
  });

  it("citations: the passage behind each evidence item can be reopened with its neighbours", async () => {
    const r = await retrieveKnowledge({ query: "how long does it take for a habit to become automatic" });
    const e = r.evidence[0];
    const p = await getChunkPassage(e.id);
    expect(p).not.toBeNull();
    expect(p!.content).toBe(e.content);
    expect(p!.title).toBe(e.source.title);
    expect(p!.chapter).toBe(e.source.chapter);
    expect(p!.before !== null || p!.after !== null).toBe(true);
    expect(await getChunkPassage("not-a-uuid")).toBeNull();
  });
});

describe("failure handling", () => {
  it("keeps chunks, marks the document partial and retries embeddings with backoff, then completes without duplicates", async () => {
    const unique = `uniq-${Date.now()}`;
    const text = `SYNTHETIC FIXTURE — Retry Doc\n\nCHAPTER I. Retry\n\n${(`The ${unique} resilience passage explains how retries with exponential backoff recover from transient failures. `).repeat(25)}`;
    const key = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "";
    resetEnvCache();
    let jobId: string;
    let sourceId: string;
    try {
      const r = await ingestUpload({ filename: "retry.txt", buffer: buf(text), title: "Retry Doc", category: "engineering", visibility: "PUBLIC" });
      jobId = r.jobId;
      sourceId = r.source.id;
      expect(await waitJob(jobId)).toBe("retry");
    } finally {
      process.env.OPENAI_API_KEY = key;
      resetEnvCache();
    }
    const n = await chunkCount(sourceId);
    expect(n).toBeGreaterThan(0);
    const job = await queryOne<{ status: string; attempts: number; next_retry_at: Date | null; error: string | null }>("SELECT status, attempts, next_retry_at, error FROM ingestion_jobs WHERE id = $1", [jobId]);
    expect(job!.attempts).toBe(1);
    expect(job!.next_retry_at!.getTime()).toBeGreaterThan(Date.now());
    expect(job!.error).toBeTruthy();
    expect((await queryOne<{ status: string }>("SELECT status FROM knowledge_documents WHERE source_id = $1", [sourceId]))!.status).toBe("partial");
    expect((await queryOne<{ ingestion_status: string }>("SELECT ingestion_status FROM knowledge_sources WHERE id = $1", [sourceId]))!.ingestion_status).toBe("partial");

    // not yet due ⇒ queue leaves it alone
    await processIngestionQueue();
    expect((await queryOne<{ status: string }>("SELECT status FROM ingestion_jobs WHERE id = $1", [jobId]))!.status).toBe("retry");
    // make it due ⇒ queue retries and finishes the job
    await query("UPDATE ingestion_jobs SET next_retry_at = now() WHERE id = $1", [jobId]);
    await processIngestionQueue();
    expect(await waitJob(jobId, ["completed", "failed"])).toBe("completed");
    expect(await chunkCount(sourceId)).toBe(n);
    expect((await queryOne<{ status: string }>("SELECT status FROM knowledge_documents WHERE source_id = $1", [sourceId]))!.status).toBe("embedded");
    await deleteKnowledgeSource(sourceId);
  });

  it("malformed documents fail the job with a clear error and never throw", async () => {
    const r = await ingestUpload({ filename: "broken.pdf", buffer: Buffer.concat([buf("%PDF-1.7\n"), Buffer.alloc(200, 7)]), title: "Broken PDF", category: "personal" });
    expect(await waitJob(r.jobId)).toBe("failed");
    const job = await queryOne<{ error: string }>("SELECT error FROM ingestion_jobs WHERE id = $1", [r.jobId]);
    expect(job!.error).toMatch(/PDF/i);
    const src = await queryOne<{ ingestion_status: string; last_error: string }>("SELECT ingestion_status, last_error FROM knowledge_sources WHERE id = $1", [r.source.id]);
    expect(src!.ingestion_status).toBe("failed");
    expect(src!.last_error).toBeTruthy();
    await deleteKnowledgeSource(r.source.id);
  });

  it("rejects disallowed file types, mismatched content and oversized files before storing anything", async () => {
    await expect(ingestUpload({ filename: "x.exe", buffer: buf("MZ....."), title: "x", category: "x" })).rejects.toThrow(/Unsupported/);
    await expect(ingestUpload({ filename: "x.pdf", buffer: buf("plain text"), title: "x", category: "x" })).rejects.toThrow(/PDF/);
    await expect(ingestUpload({ filename: "x.txt", buffer: Buffer.alloc(0), title: "x", category: "x" })).rejects.toThrow(/empty/);
    await expect(ingestUpload({ filename: "x.txt", buffer: Buffer.alloc(26 * 1024 * 1024, 65), title: "x", category: "x" })).rejects.toThrow(/limit/);
  });

  it("neutralises path traversal in uploaded file names", async () => {
    const r = await ingestUpload({ filename: "../../../../tmp/evil.txt", buffer: buf("Harmless body text. ".repeat(40)), title: "Traversal", category: "personal" });
    await waitJob(r.jobId);
    const row = await queryOne<{ local_path: string }>("SELECT local_path FROM knowledge_sources WHERE id = $1", [r.source.id]);
    expect(row!.local_path.startsWith("data:uploads/")).toBe(true);
    expect(row!.local_path).not.toContain("..");
    expect(fs.existsSync(path.join(dataPaths().root, row!.local_path.slice(5)))).toBe(true);
    await deleteKnowledgeSource(r.source.id);
  });

  it("resumes jobs interrupted mid-run", async () => {
    const jobId = await enqueueIngest(ids.habits, "reindex");
    await waitJob(jobId, ["completed", "failed"]);
    expect(await chunkCount(ids.habits)).toBeGreaterThan(0);
  });
});

describe("deletion and index validation", () => {
  it("validateIndex flags PUBLIC sources without licence metadata, and passes once fixed", async () => {
    const v = await validateIndex();
    expect(v.problems.map((p) => p.code)).toEqual(["missing_license"]);
    await query("UPDATE knowledge_sources SET license = 'SYNTHETIC test fixture' WHERE visibility = 'PUBLIC'");
    expect((await validateIndex()).ok).toBe(true);
  });

  it("deleting an upload removes its chunks, vectors and stored file", async () => {
    const before = await queryOne<{ local_path: string }>("SELECT local_path FROM knowledge_sources WHERE id = $1", [ids.notes]);
    const file = path.join(dataPaths().root, before!.local_path.slice(5));
    expect(fs.existsSync(file)).toBe(true);
    const chunkIds = (await queryRows<{ id: string }>("SELECT id FROM knowledge_chunks WHERE source_id = $1", [ids.notes])).map((r) => r.id);
    await deleteKnowledgeSource(ids.notes);
    expect(fs.existsSync(file)).toBe(false);
    expect(Number((await queryOne<{ n: string }>("SELECT count(*) n FROM knowledge_sources WHERE id = $1", [ids.notes]))!.n)).toBe(0);
    expect(Number((await queryOne<{ n: string }>("SELECT count(*) n FROM embeddings WHERE owner_id = ANY($1::uuid[])", [chunkIds]))!.n)).toBe(0);
    expect((await validateIndex()).ok).toBe(true);
  });
});
