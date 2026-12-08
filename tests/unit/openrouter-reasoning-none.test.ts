/**
 * "Reasoning off" on the openrouter provider path. OpenRouter understands `reasoning: {enabled: false}`; self-hosted
 * OpenAI-compatible servers (the shared Qwen endpoint, qwen4-35b) ignore it and keep thinking, and sending it next to
 * `reasoning_effort` defeats `reasoning_effort` (measured by the sibling clone: 0 vs 486-2689 hidden chars per call).
 * So for a non-OpenRouter base URL the request carries `reasoning_effort: "none"` only; requests to openrouter.ai are unchanged.
 */
import { afterEach, describe, expect, it } from "vitest";
import { resetEnvCache } from "@/server/config";
import { chatParams } from "@/server/ai/openrouter-provider";

function withEnv(base: string) {
  process.env.AI_PROVIDER = "openrouter";
  process.env.OPENROUTER_BASE_URL = base;
  process.env.OPENROUTER_API_KEY = "sk-test-fake";
  process.env.OPENROUTER_MODEL = "m";
  resetEnvCache();
}
afterEach(() => {
  for (const k of ["AI_PROVIDER", "OPENROUTER_BASE_URL", "OPENROUTER_API_KEY", "OPENROUTER_MODEL"]) delete process.env[k];
  resetEnvCache();
});

describe("chatParams reasoning none", () => {
  it("sends reasoning_effort none and no reasoning object to a self-hosted OpenAI-compatible endpoint", () => {
    withEnv("http://192.168.1.10:8081/v1");
    const p = chatParams({ reasoningEffort: "none" });
    expect(p.reasoning_effort).toBe("none");
    expect(p).not.toHaveProperty("reasoning");
  });
  it("leaves OpenRouter requests unchanged", () => {
    withEnv("https://openrouter.ai/api/v1");
    const p = chatParams({ reasoningEffort: "none" });
    expect(p.reasoning).toEqual({ enabled: false });
    expect(p).not.toHaveProperty("reasoning_effort");
  });
  it("does not add reasoning_effort when reasoning is on", () => {
    withEnv("http://192.168.1.10:8081/v1");
    const p = chatParams({ reasoningEffort: "low" });
    expect(p).not.toHaveProperty("reasoning_effort");
    expect(p.reasoning).toMatchObject({ effort: "low" });
  });
  it("keeps the model and output budget", () => {
    withEnv("http://192.168.1.10:8081/v1");
    expect(chatParams({ reasoningEffort: "none", model: "qwen4-35b", maxOutputTokens: 256 })).toMatchObject({ model: "qwen4-35b", max_tokens: 256 });
  });
});
