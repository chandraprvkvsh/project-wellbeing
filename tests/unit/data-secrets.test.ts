import { resetEnvCache } from "@/server/config";
import { describe, expect, it, vi } from "vitest";
import { isSecretKey, stripSecrets, scrubLiteralSecrets } from "@/server/data/secrets";

describe("secret stripping", () => {
  it("drops credential-looking keys at any depth", () => {
    const out = stripSecrets({ a: 1, api_key: "x", nested: { OPENAI_API_KEY: "y", password: "p", keep: "ok", list: [{ token: "t", v: 2 }] }, apiKey: "z", clientSecret: "s" });
    expect(out).toEqual({ a: 1, nested: { keep: "ok", list: [{ v: 2 }] } });
  });
  it("preserves dates as ISO strings", () => {
    expect(stripSecrets({ at: new Date("2026-01-02T03:04:05.000Z") })).toEqual({ at: "2026-01-02T03:04:05.000Z" });
  });
  it("masks key-shaped values", () => {
    const out = stripSecrets({ note: "my key is sk-proj-abcdefghijklmnopqrstuvwxyz0123456789 ok" });
    expect(JSON.stringify(out)).not.toMatch(/sk-proj-abcdef/);
  });
  it("keeps token-usage metadata when using the narrow pattern", () => {
    expect(stripSecrets({ usage: { inputTokens: 3, outputTokens: 4 }, api_key: "x" }, false)).toEqual({ usage: { inputTokens: 3, outputTokens: 4 } });
    expect(isSecretKey("inputTokens", true)).toBe(true); // broad pattern (settings) is deliberately strict
    expect(isSecretKey("inputTokens", false)).toBe(false);
  });
});

it("redacts the literal OpenRouter credential even without a sk- prefix", () => {
  vi.stubEnv("OPENROUTER_API_KEY", "fictional-local-credential");
  resetEnvCache();
  try { expect(scrubLiteralSecrets("prefix fictional-local-credential suffix")).toBe("prefix [REDACTED] suffix"); }
  finally { vi.unstubAllEnvs(); resetEnvCache(); }
});
