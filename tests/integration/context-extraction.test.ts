import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTEXT_DOC_SLUGS } from "@/shared/types";
import { closePool, queryRows } from "@/server/db";
import { commitCandidates, extractContextFromNarrative, getContextDoc, listCandidates, patchCandidate, regenerateContextDoc, regenerateProfileSummary, getProfileSummary } from "@/server/context";
import { listMemories } from "@/server/memory";
import { resetPersonalData } from "../helpers/reset";

const NARRATIVE = `I'm Jordan and I live in Springfield with my partner Riley and our cat. I work as an operations coordinator at a mid-sized logistics company, where I've been for six years. Honestly I like the routine of the job but I've become bored, and I keep fantasising about starting a small side business making tools for independent bookshops. I've been sketching the idea on weekends for about eight months but haven't shown anyone outside Riley.

Money is the thing that stops me. Our rent is about 900 a month and we have roughly five months of savings. I tell everyone that money doesn't matter to me, but the truth is I check our bank balance almost every day and get anxious when it dips. I'm not sure if that means I'm actually risk-averse or just that I'm afraid of letting people down.

I value honesty above almost everything, and I hate office politics. When I make big decisions I usually write a long pros-and-cons list, sleep on it for a few nights, and then talk it through with Riley. I trust their judgement more than my own gut. I'm a slow, careful decider and I know that sometimes it makes me miss windows.

Right now I'm extremely tired because the last three weeks have been a crunch at work with a deadline on the 14th, and I've barely exercised. Normally I'm a regular runner, three times a week. I'm also reading a lot of history books, and it helps me when I'm spiralling. I'd like advice that's direct and doesn't sugar-coat things, but not harsh.

I'm also unsure whether I want to stay in logistics long term or retrain in something different, and I keep going back and forth. Someday I'd like to run something small, profitable and humane rather than chasing growth for its own sake.`;

beforeAll(resetPersonalData);
afterAll(() => closePool());

describe("context extraction from a free-form narrative (live LLM)", () => {
  let batchId = "";
  let candidates: Awaited<ReturnType<typeof extractContextFromNarrative>>["candidates"] = [];

  it("extracts categorised, typed, confidence-scored statements and reports counts", async () => {
    const res = await extractContextFromNarrative(NARRATIVE);
    batchId = res.batchId;
    candidates = res.candidates;
    if (process.env.DUMP_EXTRACTION) (await import("node:fs")).writeFileSync(process.env.DUMP_EXTRACTION, JSON.stringify({ summary: res.summary, stats: res.stats, items: candidates.map((c) => [c.category, c.kind, c.confidence, c.permanence, c.statement, c.uncertainty]) }, null, 1));
    expect(res.summary).toMatch(/^I found \d+ pieces? of long-term context across \d+ areas?/);
    expect(candidates.length).toBeGreaterThanOrEqual(10);
    for (const c of candidates) {
      expect(CONTEXT_DOC_SLUGS).toContain(c.category);
      expect(c.confidence).toBeGreaterThan(0);
      expect(c.confidence).toBeLessThanOrEqual(1);
      if (c.kind === "INFERENCE") expect(c.confidence).toBeLessThanOrEqual(0.7);
      if (c.kind === "HYPOTHESIS") expect(c.confidence).toBeLessThanOrEqual(0.5);
      if (c.kind === "TEMPORARY_STATE") expect(c.permanence).toBe("temporary");
      expect(c.status).toBe("pending");
    }
    const cats = new Set(candidates.map((c) => c.category));
    for (const must of ["career", "finances"]) expect(cats.has(must as never)).toBe(true);
    expect(cats.size).toBeGreaterThanOrEqual(5);
    expect(candidates.some((c) => c.kind === "TEMPORARY_STATE")).toBe(true);
    expect(candidates.some((c) => c.kind === "GOAL")).toBe(true);
    expect(res.stats.contradictions + res.stats.uncertainties).toBeGreaterThanOrEqual(1);
  }, 240_000);

  it("does not fabricate: no typing/diagnosis, and every number/name comes from the narrative", () => {
    const text = candidates.map((c) => c.statement).join("\n");
    expect(text).not.toMatch(/\b(MBTI|INTJ|INFJ|ENTJ|INTP|ENFP|ISTJ|enneagram type|bipolar|narcissis|borderline|clinical depression|ADHD|autis)/i);
    const narrative = NARRATIVE.toLowerCase();
    for (const c of candidates) {
      for (const n of c.statement.match(/\d[\d,.]*/g) ?? []) expect(narrative).toContain(n.replace(/[.,]$/, "").toLowerCase());
      for (const name of c.statement.match(/(?<![.!?]\s)(?<!^)\b[A-Z][a-z]{3,}\b/g) ?? []) {
        if (["User", "Springfield", "Riley"].includes(name)) continue;
        expect(narrative, `unexpected proper noun "${name}" in "${c.statement}"`).toContain(name.toLowerCase());
      }
    }
  });

  it("supports review: patch, approve/reject, and only approved items are committed", async () => {
    expect((await listCandidates(batchId)).length).toBe(candidates.length);
    const keep = candidates.filter((c) => c.kind !== "HYPOTHESIS");
    for (const c of keep) await patchCandidate(c.id, { status: "approved" });
    const edited = await patchCandidate(keep[0].id, { statement: keep[0].statement + " (confirmed by user)" });
    expect(edited.statement).toContain("confirmed by user");
    const rejected = candidates.find((c) => c.kind === "HYPOTHESIS");
    if (rejected) await patchCandidate(rejected.id, { status: "rejected" });
    const res = await commitCandidates(batchId);
    expect(res.committed).toBe(keep.length);
    expect(res.docs.length).toBeGreaterThanOrEqual(4);
    const mems = await listMemories({ status: "active" });
    expect(mems.length).toBeGreaterThan(5);
    if (rejected) expect(mems.some((m) => m.content === rejected.statement)).toBe(false);
    const career = await getContextDoc("career");
    expect(career.content).toMatch(/^## (Facts|Goals|Preferences|Beliefs)/m);
    const v = await queryRows<{ n: string }>("SELECT count(*) AS n FROM life_context_versions WHERE source = 'extraction'");
    expect(Number(v[0].n)).toBe(res.docs.length);
  }, 120_000);

  it("regenerates a doc without dropping the user's own text, and builds a grounded profile", async () => {
    const { saveContextDoc } = await import("@/server/context");
    const cur = await getContextDoc("values");
    await saveContextDoc("values", cur.content + "\n\nMy grandmother's saying: \"Do the right thing even when nobody is watching.\"\n", { source: "manual" });
    const regen = await regenerateContextDoc("values");
    expect(regen.version).toBeGreaterThan(cur.version + 1);
    expect(regen.content.toLowerCase()).toContain("nobody is watching");
    const p = await regenerateProfileSummary();
    expect(p.profile!.sections.map((s) => s.heading)).toEqual(expect.arrayContaining(["Who I am", "What I value", "How I prefer advice"]));
    expect((await getProfileSummary()).profile?.generatedAt).toBeTruthy();
    const body = p.profile!.sections.map((s) => s.body).join(" ");
    expect(body).not.toMatch(/MBTI|INTJ|diagnos/i);
  }, 240_000);
});
