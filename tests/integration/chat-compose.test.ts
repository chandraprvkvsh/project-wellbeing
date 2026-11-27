import { afterAll, describe, expect, it } from "vitest";
import { closePool } from "@/server/db";
import { composeInstructions, safetySections } from "@/server/orchestrator/compose";
import { heuristicAnalysis } from "@/server/orchestrator/analyzer";
import { defaultSettings } from "@/server/settings";
import { setPreference, deletePreference } from "@/server/settings";

afterAll(() => closePool());

const base = { settings: defaultSettings(), evidenceBlock: "", webEnabled: true, toolNames: ["calculate"], now: new Date("2026-10-01T12:00:00Z") };
const advice = { directness: "direct", length: "concise", stance: "challenge", style: "practical", evidence: "balanced", horizon: "long_term" } as const;

describe("prompt composition", () => {
  it("composes modular prompts with date, advice preferences and the no-evidence guard", async () => {
    const p = await composeInstructions({ ...base, analysis: heuristicAnalysis("Help me plan my week"), advice });
    expect(p).toContain("Project Wellbeing");
    expect(p).toContain("2026-10-01");
    expect(p).toContain("Never invent facts about the user");
    expect(p).toContain("Challenge the user's thinking");
    expect(p).toContain("Emphasise long-term direction");
    expect(p).toContain("No personal context, memories");
    expect(p).toContain("# Safety principles");
    expect(p).not.toMatch(/\{\{/);
  });

  it("adds conditional safety sections by sensitivity and keeps them out otherwise", async () => {
    const health = await composeInstructions({ ...base, analysis: heuristicAnalysis("I've had chest pain for two days, what should I do?") });
    expect(health).toContain("Health safety");
    expect(health).toContain("red flags");
    const fin = await composeInstructions({ ...base, analysis: heuristicAnalysis("Should I invest my savings or pay off debt?") });
    expect(fin).toContain("Financial safety");
    expect(fin).not.toContain("Health safety");
    const mental = await composeInstructions({ ...base, analysis: heuristicAnalysis("My partner and I had a fight and I feel hopeless") });
    expect(mental).toContain("Relationships & emotional wellbeing");
    const plain = await composeInstructions({ ...base, analysis: heuristicAnalysis("What does Stoicism say about control?") });
    expect(plain).not.toContain("Health safety");
    expect(plain).not.toContain("Financial safety");
    expect(safetySections(heuristicAnalysis("hi"))).toEqual([]);
  });

  it("includes web-research/rag/memory prompts only when enabled and places the evidence block last", async () => {
    const a = heuristicAnalysis("What is the latest research on habits?");
    const on = await composeInstructions({ ...base, analysis: a, evidenceBlock: "# EVIDENCE\n[K1] x" });
    expect(on).toContain("# Web research");
    expect(on).toContain("# Knowledge library");
    expect(on.trim().endsWith("[K1] x")).toBe(true);
    const off = await composeInstructions({ ...base, settings: { ...base.settings, ragEnabled: false, memoryEnabled: false }, webEnabled: false, analysis: a });
    expect(off).not.toContain("# Web research");
    expect(off).not.toContain("# Knowledge library");
    expect(off).not.toContain("# Memory");
    expect(off).toContain("Web search is not available");
  });

  it("honours user prompt overrides stored in preferences", async () => {
    await setPreference("prompt.system", "OVERRIDDEN SYSTEM PROMPT {{today}}");
    try {
      const p = await composeInstructions({ ...base, analysis: heuristicAnalysis("hello there friend") });
      expect(p).toContain("OVERRIDDEN SYSTEM PROMPT 2026-10-01");
    } finally {
      await deletePreference("prompt.system");
    }
  });
});
