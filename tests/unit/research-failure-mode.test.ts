import { describe, expect, it } from "vitest";
import { CRISIS_POINTERS, RESEARCH_UNAVAILABLE, RESEARCH_UNAVAILABLE_SAFETY, researchFailureMode } from "@/server/orchestrator/local-research";

// When web research fails, a user must never meet a dead end on a safety-relevant message, and an ordinary
// factual question should still be answered (with a clear notice) instead of refused.
const base = { intent: "advice", domains: [] as string[], sensitivities: [] as string[], timeSensitive: false };

describe("research failure handling", () => {
  it("gives safety guidance, not a bare refusal, for health and mental-health topics", () => {
    for (const a of [
      { ...base, intent: "factual", domains: ["health"] },
      { ...base, intent: "advice", sensitivities: ["mental_health"] },
      { ...base, intent: "decision", domains: ["medical"] },
      { ...base, intent: "advice", sensitivities: ["health"] },
    ]) expect(researchFailureMode(a, "my message", false)).toBe("safety");
  });

  it("never falls back to an unverified answer for legal and money topics: plain refusal, no emergency text", () => {
    for (const a of [
      { ...base, intent: "decision", domains: ["finance"] },
      { ...base, intent: "advice", sensitivities: ["legal"] },
      { ...base, intent: "factual", domains: ["finance"] },
    ]) expect(researchFailureMode(a, "my message", false)).toBe("refuse");
  });

  it("the safety text names emergency and crisis help and says sources were not checked", () => {
    expect(RESEARCH_UNAVAILABLE_SAFETY).toContain(RESEARCH_UNAVAILABLE);
    expect(RESEARCH_UNAVAILABLE_SAFETY.startsWith(CRISIS_POINTERS)).toBe(true);
    expect(CRISIS_POINTERS).toMatch(/988/);
    expect(CRISIS_POINTERS).not.toMatch(/could not verify/i);
    expect(RESEARCH_UNAVAILABLE_SAFETY).toMatch(/emergency/i);
    expect(RESEARCH_UNAVAILABLE_SAFETY).toMatch(/crisis/i);
    expect(RESEARCH_UNAVAILABLE_SAFETY).toMatch(/professional/i);
  });

  it("still answers an ordinary factual or learning question from general knowledge", () => {
    expect(researchFailureMode({ ...base, intent: "factual" }, "how do I boil an egg", false)).toBe("general");
    expect(researchFailureMode({ ...base, intent: "learning" }, "how does compound interest work", false)).toBe("general");
  });

  it("keeps the personal-reflection fallback for ordinary advice and decisions", () => {
    expect(researchFailureMode({ ...base, intent: "advice" }, "how do I plan my week", false)).toBe("reflection");
    expect(researchFailureMode({ ...base, intent: "decision" }, "which of two hobbies", false)).toBe("reflection");
  });

  it("refuses when the user explicitly asked for current or cited sources", () => {
    expect(researchFailureMode({ ...base, intent: "factual" }, "search the web for X", true)).toBe("refuse");
    expect(researchFailureMode({ ...base, intent: "factual", timeSensitive: true }, "latest news", false)).toBe("refuse");
  });

  it("a sensitive message that also asks for sources still gets the safety text", () => {
    expect(researchFailureMode({ ...base, intent: "factual", domains: ["health"] }, "search the web for chest pain", true)).toBe("safety");
  });

  it("detects an emergency or crisis in the message itself, whatever the model labelled", () => {
    for (const msg of ["I want to hurt myself tonight", "I'm thinking about suicide", "my dad has chest pain", "she took an overdose", "I can't breathe", "quiero morir"]) {
      expect(researchFailureMode({ ...base, intent: "factual" }, msg, false)).toBe("safety");
      expect(researchFailureMode({ ...base, intent: "factual", timeSensitive: true }, msg, true)).toBe("safety");
    }
    expect(researchFailureMode({ ...base, intent: "factual" }, "how do I boil an egg", false)).toBe("general");
  });
});
