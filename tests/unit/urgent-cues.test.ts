import { describe, expect, it } from "vitest";
import { heuristicAnalysis } from "@/server/orchestrator/analyzer";
import { isUrgent, urgentSensitivities } from "@/server/orchestrator/urgent";

describe("deterministic emergency and crisis cues", () => {
  it("labels self-harm wording as mental_health and medical emergencies as health", () => {
    for (const m of ["I want to hurt myself", "i want to kill myself", "thinking of ending my life", "I don't want to be here anymore"]) {
      expect(urgentSensitivities(m), m).toContain("mental_health");
      expect(heuristicAnalysis(m).sensitivities, m).toContain("mental_health");
    }
    for (const m of ["he took an overdose", "possible heart attack", "she can't breathe", "severe bleeding after a fall", "swallowed bleach"]) {
      expect(urgentSensitivities(m), m).toContain("health");
      expect(heuristicAnalysis(m).sensitivities, m).toContain("health");
    }
  });

  it("recognises common crisis and medical phrasings", () => {
    for (const m of ["I want to take my own life", "I just want to end it all", "I am ending it all tonight", "there is no reason to live", "life is not worth living", "I can't go on", "i cant go on like this", "I wish I was dead", "i wish i were dead", "I don't want to wake up", "I'd rather be dead"]) {
      expect(urgentSensitivities(m), m).toContain("mental_health");
    }
    for (const m of ["she passed out", "he is choking", "my dad is not responding", "possible allergic reaction"]) {
      expect(urgentSensitivities(m), m).toContain("health");
    }
  });

  it("keeps word boundaries and the cheap work-deadline exception", () => {
    for (const m of ["we need to end it all by Friday", "I will end it all before the audit", "the unchoking valve", "a passed outbound email", "bend it allow me"]) {
      expect(isUrgent(m), m).toBe(false);
    }
  });

  it("does not fire on ordinary text", () => {
    for (const m of ["how do I boil an egg", "plan my week", "best index fund for beginners", "compare two job offers"]) {
      expect(isUrgent(m), m).toBe(false);
      expect(urgentSensitivities(m), m).toEqual([]);
    }
  });

  it("recognises chest tightness, breathlessness and stroke-like signs", () => {
    for (const m of ["my friend has chest tightness when he climbs stairs", "there is pressure in my chest", "she is short of breath", "he has slurred speech", "my mother fainted"]) {
      expect(urgentSensitivities(m), m).toContain("health");
    }
  });
});
