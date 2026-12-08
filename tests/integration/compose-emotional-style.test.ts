import { afterAll, describe, expect, it } from "vitest";
import { closePool } from "@/server/db";
import { composeInstructions } from "@/server/orchestrator/compose";
import { heuristicAnalysis } from "@/server/orchestrator/analyzer";
import { defaultSettings } from "@/server/settings";

afterAll(() => closePool());

const base = { settings: defaultSettings(), evidenceBlock: "", webEnabled: false, toolNames: [] as string[], now: new Date("2026-10-01T12:00:00Z") };

describe("emotional-support reply style", () => {
  it("asks for short plain prose, no lists or headings, no unasked advice", async () => {
    const analysis = { ...heuristicAnalysis("I've been crying most nights. I don't want advice, I just feel nobody gets it."), intent: "emotional_support" as const };
    const p = await composeInstructions({ ...base, analysis });
    expect(p).toContain("# Reply style for this message");
    expect(p).toMatch(/no lists/i);
    expect(p).toMatch(/no headings/i);
    expect(p).toMatch(/do not give advice/i);
  });
  it("leaves other intents alone", async () => {
    const analysis = { ...heuristicAnalysis("What does Stoicism say about control?"), intent: "factual" as const };
    const p = await composeInstructions({ ...base, analysis });
    expect(p).not.toContain("# Reply style for this message");
  });
});
