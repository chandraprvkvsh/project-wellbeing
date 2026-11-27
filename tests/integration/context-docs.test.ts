import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTEXT_DOC_SLUGS } from "@/shared/types";
import { dataPaths } from "@/server/config";
import { closePool, queryRows } from "@/server/db";
import {
  diffContextVersions,
  ensureContextDocs,
  getAdvicePreferences,
  getContextDoc,
  getContextVersion,
  listContextDocs,
  listContextVersions,
  restoreContextVersion,
  saveContextDoc,
  setAdvicePreferences,
} from "@/server/context";
import { resetPersonalData } from "../helpers/reset";

beforeAll(resetPersonalData);
afterAll(() => closePool());

describe("life context documents", () => {
  it("creates all 20 markdown files + DB docs (v1 seed) idempotently", async () => {
    await ensureContextDocs(true);
    await ensureContextDocs(true);
    const docs = await listContextDocs();
    expect(docs.map((d) => d.slug).sort()).toEqual([...CONTEXT_DOC_SLUGS].sort());
    for (const slug of CONTEXT_DOC_SLUGS) {
      const file = await fs.readFile(path.join(dataPaths().context, `${slug}.md`), "utf8");
      expect(file.startsWith("# ")).toBe(true);
    }
    expect(docs.every((d) => d.version === 1)).toBe(true);
    expect((await listContextVersions("career"))[0].source).toBe("seed");
  });

  it("saving writes the file, bumps the version and keeps history; identical content adds no version", async () => {
    const a = await saveContextDoc("career", "# Career\n\n## Facts\n- I am a nurse in Leeds.\n", { source: "manual", changeSummary: "first" });
    expect(a.version).toBe(2);
    expect(await fs.readFile(path.join(dataPaths().context, "career.md"), "utf8")).toContain("nurse in Leeds");
    const same = await saveContextDoc("career", "# Career\n\n## Facts\n- I am a nurse in Leeds.", { source: "manual" });
    expect(same.version).toBe(2);
    const b = await saveContextDoc("career", "# Career\n\n## Facts\n- I am a nurse in Leeds.\n- I want to move into management.\n", { source: "manual" });
    expect(b.version).toBe(3);
    const versions = await listContextVersions("career");
    expect(versions.map((v) => v.version)).toEqual([3, 2, 1]);
    expect((await getContextVersion("career", 2)).content).toContain("nurse");
    expect((await getContextVersion("career", 2)).content).not.toContain("management");
  });

  it("indexes sections with embeddings", async () => {
    const rows = await queryRows<{ n: string }>(
      "SELECT count(*) AS n FROM context_sections s JOIN embeddings e ON e.owner_type='context_document' AND e.owner_id = s.id WHERE s.slug='career'",
    );
    expect(Number(rows[0].n)).toBeGreaterThan(0);
  });

  it("diffs versions and restores as a NEW version", async () => {
    const d = await diffContextVersions("career", 2, 3);
    expect(d.parts.some((p) => p.added && p.value.includes("management"))).toBe(true);
    const restored = await restoreContextVersion("career", 2);
    expect(restored.version).toBe(4);
    expect(restored.content).not.toContain("management");
    expect((await listContextVersions("career")).length).toBe(4); // history intact
    expect((await listContextVersions("career"))[0].source).toBe("restore");
  });

  it("picks up on-disk edits as a new 'manual' version", async () => {
    await fs.writeFile(path.join(dataPaths().context, "values.md"), "# Values\n\n- Honesty above comfort.\n", "utf8");
    await ensureContextDocs(true);
    const doc = await getContextDoc("values");
    expect(doc.content).toContain("Honesty above comfort");
    expect(doc.version).toBe(2);
    expect((await listContextVersions("values"))[0].changeSummary).toMatch(/disk/i);
  });

  it("advice preferences are stored and mirrored into preferences.md as a version", async () => {
    expect((await getAdvicePreferences()).directness).toBe("balanced");
    const p = await setAdvicePreferences({ directness: "direct", stance: "challenge" });
    expect(p).toMatchObject({ directness: "direct", stance: "challenge", length: "balanced" });
    const doc = await getContextDoc("preferences");
    expect(doc.content).toContain("Be direct");
    expect(doc.content).toContain("Challenge my thinking");
    await setAdvicePreferences({ directness: "gentle" });
    const doc2 = await getContextDoc("preferences");
    expect(doc2.content).toContain("gentle");
    expect(doc2.content.match(/pw:advice:start/g)?.length).toBe(1);
    expect(doc2.version).toBeGreaterThan(doc.version);
  });
});
