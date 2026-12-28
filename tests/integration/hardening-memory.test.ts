import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetEnvCache } from "@/server/config";
import { closePool, query } from "@/server/db";
import { saveContextDoc } from "@/server/context/docs";
import { routeContext } from "@/server/context/router";
import { retrieveLifeContext } from "@/server/context/retrieve";
import { retrieveMemories } from "@/server/memory/retrieve";
import { fuseEvidence, renderEvidenceBlock } from "@/server/orchestrator/evidence";
import type { ContextRoute, EvidenceItem } from "@/shared/types";
import { resetPersonalData } from "../helpers/reset";

beforeAll(() => {
  process.env.OPENAI_API_KEY = ""; // keyword retrieval only: deterministic and free
  resetEnvCache();
});
beforeEach(() => resetPersonalData());
afterAll(() => closePool());

const route = (...domains: ContextRoute["domains"]): ContextRoute => ({ domains, confidence: 0.9, reason: "test" });

describe("I. context quality", () => {
  it("untouched templates never become 'facts': nothing is retrieved until the user writes something", async () => {
    expect(await retrieveLifeContext({ query: "what is my career goal and savings", route: route("career", "finance", "goals") })).toEqual([]);
    expect(await retrieveLifeContext({ query: "tell me about my values and health", route: route("identity", "health") })).toEqual([]);
  });

  it("only the user's filled documents are retrieved, and only for routed domains", async () => {
    await saveContextDoc("career", "# Career\n\nI am a primary-school teacher and want to open a small bakery.\n", { source: "manual" });
    const career = await retrieveLifeContext({ query: "my teacher career goal", route: route("career") });
    expect(career.length).toBeGreaterThan(0);
    expect(career.every((e) => e.source.contextSlug === "career")).toBe(true);
    const health = await retrieveLifeContext({ query: "my teacher career goal", route: route("health") });
    expect(health.some((e) => e.source.contextSlug === "career")).toBe(false);
  });

  it("finds the user's profession from About Me for a work question without adding identity to unrelated topics", async () => {
    await saveContextDoc("about-me", "# About Me\n\nI am a primary-school teacher who runs weekend baking classes.\n", { source: "manual" });
    const query = "Based on my saved context, what do I do for work, what is my walking goal, and what kind of advice do I prefer?";
    const hits = await retrieveLifeContext({ query, route: await routeContext(query) });
    expect(hits.some(e => e.source.contextSlug === "about-me" && e.content.includes("primary-school teacher"))).toBe(true);
    const unrelated = await retrieveLifeContext({ query: "my walking routine", route: route("health") });
    expect(unrelated.some(e => e.source.contextSlug === "about-me")).toBe(false);
  });

  it("generic questions route to no private domains", async () => {
    const r = await routeContext("What is the capital of France?");
    expect(r.domains).toEqual([]);
  });

  it("two of the user's own records that disagree (5 vs 8 months) are flagged so the model must ask which is current", async () => {
    await saveContextDoc("finances", "# Finances\n\nI have 5 months of savings for the bakery plan.\n", { source: "manual" });
    await query("INSERT INTO memories (type, kind, domain, content, status, user_confirmed, confidence) VALUES ('semantic','FACT','finance','User has eight months of savings.','active',true,0.9)");
    const life = await retrieveLifeContext({ query: "how many months of savings do I have", route: route("finance", "career") });
    const mem = await retrieveMemories({ query: "months of savings", limit: 6 });
    expect(life.length).toBeGreaterThan(0);
    expect(mem.length).toBeGreaterThan(0);
    const fused = fuseEvidence({ personal: life, memories: mem, conversations: [], knowledge: [], web: [] }, { maxTokens: 4000 }, { query: "savings" });
    const personalNumeric = fused.conflicts.filter((c) => c.kind === "numbers" && c.personal);
    expect(personalNumeric.length).toBeGreaterThanOrEqual(1);
    expect(personalNumeric[0].reason).toMatch(/5 months vs 8 months|8 months vs 5 months/);
    expect(renderEvidenceBlock(fused.items, fused.conflicts)).toMatch(/ask which is current/);
  });
});

describe("I. memory explosion is bounded", () => {
  it("300 matching memories never flood the prompt: retrieval honours its limit and fusion caps the group", async () => {
    await query("INSERT INTO memories (type, kind, content, status, user_confirmed, confidence, importance) SELECT 'semantic','FACT','User worked on project number ' || g || ' with the platform team','active',true,0.8, random() FROM generate_series(1, 300) g");
    const hits = await retrieveMemories({ query: "project platform team", limit: 6 });
    expect(hits.length).toBeLessThanOrEqual(6);
    const many: EvidenceItem[] = Array.from({ length: 60 }, (_, i) => ({
      id: `m${i}`, label: "", type: "MEMORY", source: { title: "Memory" }, content: `Distinct memory text number ${i} about ${["alpha", "beta", "gamma", "delta"][i % 4]} topics ${i * 7919}`,
      relevance: 0.9 - i / 200, authority: 1, recency: 0.5, personalRelevance: 1, confidence: 0.8,
    }));
    const fused = fuseEvidence({ personal: [], memories: many, conversations: [], knowledge: [], web: [] }, { maxTokens: 7000 });
    expect(fused.items.filter((i) => i.type === "MEMORY").length).toBeLessThanOrEqual(6);
    expect(fused.dropped.length).toBeGreaterThanOrEqual(50); // the rest is dropped (group cap or near-duplicate), never sent
  });
});
