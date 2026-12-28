import JSZip from "jszip";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, query, queryOne } from "@/server/db";
import { buildExportZip, exportToBuffer, importExportZip, resetPersonalData, RESET_CONFIRMATION } from "@/server/data";
import { ids, seedPersonal, snapshot, useOfflineAI, wipeAll } from "./data-helpers";

const FAKE_KEY = "sk-proj-TESTKEYnotrealabcdefghijklmnopqrstuvwxyz0123456789";

beforeEach(wipeAll);
afterAll(async () => {
  await wipeAll();
  await closePool();
});

async function entries(buf: Buffer) {
  const zip = await JSZip.loadAsync(buf);
  const out: Record<string, string> = {};
  for (const [name, f] of Object.entries(zip.files)) if (!f.dir) out[name] = await f.async("string");
  return out;
}

describe("export", () => {
  beforeAll(() => useOfflineAI(FAKE_KEY)); // a fake "server key" whose literal must never appear in an export
  it("produces the documented structure with counts, checksums and no secrets", async () => {
    await seedPersonal({ secretText: FAKE_KEY });
    const buf = await exportToBuffer();
    const files = await entries(buf);
    const names = Object.keys(files);
    for (const dir of ["conversations/", "context/", "memories/", "settings/", "knowledge-manifest/", "metadata/"]) expect(names.some((n) => n.startsWith(dir))).toBe(true);
    expect(names).toContain(`conversations/${ids.conv}.json`);

    const meta = JSON.parse(files["metadata/export.json"]);
    expect(meta).toMatchObject({ format: "project-wellbeing-export", version: 1 });
    expect(meta.counts).toMatchObject({ conversations: 2, messages: 3, memories: 2, goals: 1, contextDocs: 1 });
    expect(meta.embeddings).toMatch(/not included/);

    // secrets: the literal env key, a key-named preference, key-shaped values and nested api_key fields are all gone
    const everything = Object.values(files).join("\n");
    expect(everything).not.toContain(FAKE_KEY);
    expect(everything).not.toContain("TESTKEYnotreal");
    expect(everything).not.toContain("SECRETVALUE");
    expect(everything).not.toMatch(/openai_api_key|"api_key"/i);
    expect(buf.includes(Buffer.from(FAKE_KEY))).toBe(false);
    const prefs = JSON.parse(files["settings/preferences.json"]) as Array<{ key: string; value: unknown }>;
    expect(prefs.map((p) => p.key).sort()).toEqual(["advice", "prompt.system", "settings", "vendor"]);
    expect(JSON.stringify(prefs.find((p) => p.key === "vendor")!.value)).toBe('{"region":"eu"}');
    // harmless token-usage metadata survives
    const conv = JSON.parse(files[`conversations/${ids.conv}.json`]);
    expect(conv.messages[1].metadata.usage).toEqual({ inputTokens: 10, outputTokens: 20 });
    expect(conv.messages[1].metadata.api_key).toBeUndefined();
    // context history is exported with all versions
    const hist = JSON.parse(files["context/versions.json"]);
    expect(hist[0].versions).toHaveLength(3);
  });

  it("includes private uploaded documents and lists sources", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { dataPaths } = await import("@/server/config");
    const file = path.join(dataPaths().uploads, "note.txt");
    fs.writeFileSync(file, "my private notes");
    await query("INSERT INTO knowledge_sources (id, title, visibility, source_type, local_path, acquisition_status) VALUES ('88888888-8888-4888-8888-888888888888','My notes','USER_PRIVATE','personal_document',$1,'available')", [file]);
    const files = await entries(await exportToBuffer());
    const sources = JSON.parse(files["knowledge-manifest/sources.json"]);
    expect(sources[0].exportedFile).toMatch(/^knowledge-manifest\/private\/8888/);
    expect(files[sources[0].exportedFile]).toBe("my private notes");
  });

  it("round-trips private uploads using the RAG module's `data:uploads/…` path convention", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { dataPaths } = await import("@/server/config");
    fs.writeFileSync(path.join(dataPaths().uploads, "abc123-journal.txt"), "dear diary");
    await query("INSERT INTO knowledge_sources (id, title, visibility, source_type, local_path, acquisition_status) VALUES ('88888888-8888-4888-8888-888888888889','Journal','USER_PRIVATE','personal_document','data:uploads/abc123-journal.txt','available')");
    const buf = await exportToBuffer();
    expect(Object.keys(await entries(buf)).some((n) => n.startsWith("knowledge-manifest/private/8888"))).toBe(true);
    await resetPersonalData({ confirm: RESET_CONFIRMATION });
    expect(fs.readdirSync(dataPaths().uploads)).toEqual([]);
    const res = await importExportZip(buf);
    const row = await queryOne<{ local_path: string; ingestion_status: string }>("SELECT local_path, ingestion_status FROM knowledge_sources WHERE id = '88888888-8888-4888-8888-888888888889'");
    expect(row!.local_path).toMatch(/^data:uploads\/88888888-.*journal\.txt$/);
    expect(fs.readFileSync(path.join(dataPaths().root, row!.local_path.slice(5)), "utf8")).toBe("dear diary");
    expect((await query("SELECT 1 FROM ingestion_jobs WHERE source_id = '88888888-8888-4888-8888-888888888889' AND status = 'queued'")).rowCount).toBe(1);
    expect(res.warnings.join(" ")).toMatch(/queued for re-indexing/);
  });
});

describe("import", () => {
  beforeAll(() => useOfflineAI("")); // no key → embedding steps fail soft as warnings (no network calls)
  it("round-trips: export → reset → import restores identical data", async () => {
    await seedPersonal();
    const before = await snapshot();
    const buf = await exportToBuffer();

    await resetPersonalData({ confirm: RESET_CONFIRMATION });
    expect((await snapshot()).conversations).toBe(0);

    const res = await importExportZip(buf);
    expect(res.imported).toMatchObject({ conversations: 2, messages: 3, memories: 2, goals: 1, contextDocs: 1 });
    const after = await snapshot();
    expect(after).toEqual(before);
    // preferences restored, secrets never
    const prefs = await query<{ key: string }>("SELECT key FROM preferences ORDER BY key");
    expect(prefs.rows.map((r) => r.key)).toEqual(["advice", "prompt.system", "settings", "vendor"]);
    // context history preserved (imported versions appended, nothing deleted)
    const versions = await query<{ version: number; content: string }>("SELECT v.version, v.content FROM life_context_versions v JOIN life_context_documents d ON d.id = v.document_id WHERE d.domain = 'career' ORDER BY v.version");
    expect(versions.rows.at(-1)!.content.trim()).toBe("Current role: teacher. Goal: open a bakery.");
    expect(versions.rows.length).toBeGreaterThanOrEqual(3);
    // embedding step must fail soft (no API key) → a warning, not an error
    expect(Array.isArray(res.warnings)).toBe(true);
  });

  it("is idempotent: importing the same archive twice adds nothing", async () => {
    await seedPersonal();
    const buf = await exportToBuffer();
    await resetPersonalData({ confirm: RESET_CONFIRMATION });
    await importExportZip(buf);
    const once = await snapshot();
    const versionsOnce = Number((await queryOne<{ n: string }>("SELECT count(*)::text n FROM life_context_versions"))!.n);
    const second = await importExportZip(buf);
    expect(second.imported).toEqual({ conversations: 0, messages: 0, memories: 0, contextDocs: 0, preferences: 0, goals: 0 });
    expect(await snapshot()).toEqual(once);
    expect(Number((await queryOne<{ n: string }>("SELECT count(*)::text n FROM life_context_versions"))!.n)).toBe(versionsOnce);
  });

  it("never destroys existing context history: merges by appending new versions", async () => {
    await seedPersonal();
    const buf = await exportToBuffer();
    await query("UPDATE life_context_documents SET content = 'locally edited later', current_version = 4 WHERE domain='career'");
    await query("INSERT INTO life_context_versions (document_id, version, content, source) SELECT id, 4, 'locally edited later', 'manual' FROM life_context_documents WHERE domain='career'");
    await importExportZip(buf);
    const vs = await query<{ content: string }>("SELECT v.content FROM life_context_versions v JOIN life_context_documents d ON d.id=v.document_id WHERE d.domain='career'");
    expect(vs.rows.map((r) => r.content)).toContain("locally edited later");
    expect(vs.rows.length).toBeGreaterThanOrEqual(4);
  });

  it("rejects a zip-slip archive, a tampered archive and malformed entries — writing nothing", async () => {
    await seedPersonal();
    const good = await exportToBuffer();
    await wipeAll();

    const slip = await JSZip.loadAsync(good);
    slip.file("../evil.txt", "x");
    await expect(importExportZip(await slip.generateAsync({ type: "nodebuffer" }))).rejects.toThrow(/Unsafe path/);

    const tampered = await JSZip.loadAsync(good);
    const name = `conversations/${ids.conv}.json`;
    tampered.file(name, (await tampered.file(name)!.async("string")).replace("Career change", "Hacked"));
    await expect(importExportZip(await tampered.generateAsync({ type: "nodebuffer" }))).rejects.toThrow(/Checksum mismatch/);

    // malformed but correctly checksummed entry → validation error, nothing inserted
    await seedPersonal();
    const { zip } = await buildExportZip();
    await wipeAll();
    const bad = JSON.parse(await zip.file(name)!.async("string"));
    bad.conversation.id = "not-a-uuid";
    zip.file(name, JSON.stringify(bad));
    const checks = JSON.parse(await zip.file("metadata/checksums.json")!.async("string"));
    const { sha } = await import("@/server/data/zip-utils");
    checks[name] = sha(JSON.stringify(bad));
    zip.file("metadata/checksums.json", JSON.stringify(checks));
    await expect(importExportZip(await zip.generateAsync({ type: "nodebuffer" }))).rejects.toThrow(/invalid/);

    await expect(importExportZip(Buffer.from("not a zip"))).rejects.toThrow(/valid zip/);
    expect((await snapshot()).conversations).toBe(0);
  });

  it("does not import credential-looking preferences even if an archive contains them", async () => {
    await seedPersonal();
    const { zip } = await buildExportZip();
    const prefs = JSON.parse(await zip.file("settings/preferences.json")!.async("string"));
    prefs.push({ key: "openai_api_key", value: "sk-proj-SHOULDNOTIMPORTabcdefghijklmnop" });
    zip.file("settings/preferences.json", JSON.stringify(prefs));
    const checks = JSON.parse(await zip.file("metadata/checksums.json")!.async("string"));
    const { sha } = await import("@/server/data/zip-utils");
    checks["settings/preferences.json"] = sha(JSON.stringify(prefs));
    zip.file("metadata/checksums.json", JSON.stringify(checks));
    await wipeAll();
    const res = await importExportZip(await zip.generateAsync({ type: "nodebuffer" }));
    expect(res.warnings.join("\n")).toMatch(/credential/);
    expect((await query("SELECT 1 FROM preferences WHERE key ILIKE '%api_key%'")).rowCount).toBe(0);
  });
});
