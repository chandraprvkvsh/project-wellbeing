import fs from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { skillInstructions } from "@/server/skills";

afterEach(() => vi.restoreAllMocks());

describe("skill loading", () => {
  it("a failed read is not cached: the next request can succeed", async () => {
    const analysis = { domains: [] as string[], intent: "smalltalk" } as never;
    const real = fs.readFile.bind(fs);
    const spy = vi.spyOn(fs, "readFile").mockRejectedValueOnce(new Error("transient read failure"));
    await expect(skillInstructions(analysis)).rejects.toThrow("transient read failure");
    spy.mockImplementation(real as never);
    const text = await skillInstructions(analysis);
    expect(text.length).toBeGreaterThan(50);
  });
});
