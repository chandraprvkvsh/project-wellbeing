/**
 * On a self-hosted OpenAI-compatible endpoint (for example qwen4-35b) there is no OpenRouter web plugin and no citation
 * annotations, so `searchWeb` must use the local SearXNG retrieval, as the Ollama provider does. OpenRouter itself is unchanged.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const searx = vi.hoisted(() => vi.fn(async () => ({ findings: "f", sources: [{ url: "https://pypi.org/project/x/", title: "x", domain: "pypi.org", snippet: "s", query: "q", cited: true }], queriesRun: ["q"], usage: {}, model: "searxng" })));
vi.mock("@/server/research/searxng", () => ({ searxngSearch: searx }));

import { resetEnvCache } from "@/server/config";
import { OpenRouterProvider } from "@/server/ai/openrouter-provider";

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
  searx.mockClear();
});

describe("OpenRouterProvider.searchWeb", () => {
  it("uses local SearXNG when the base URL is a self-hosted server", async () => {
    withEnv("http://192.168.1.10:8081/v1");
    const r = await new OpenRouterProvider().searchWeb({ query: "httpx release", instructions: "i", signal: undefined } as any);
    expect(searx).toHaveBeenCalledTimes(1);
    expect(r.sources[0].domain).toBe("pypi.org");
  });
  it("does not use SearXNG for openrouter.ai (it keeps the provider's own web plugin)", async () => {
    withEnv("https://openrouter.ai/api/v1");
    await new OpenRouterProvider().searchWeb({ query: "q", instructions: "i" } as any).catch(() => undefined);
    expect(searx).not.toHaveBeenCalled();
  });
});

describe("OPENROUTER_WEB_PLUGIN override", () => {
  it("=true keeps the provider's plugin on a proxy host (no SearXNG)", async () => {
    withEnv("http://127.0.0.1:9/v1");
    process.env.OPENROUTER_WEB_PLUGIN = "true";
    resetEnvCache();
    await new OpenRouterProvider().searchWeb({ query: "q", instructions: "i" } as any).catch(() => undefined);
    delete process.env.OPENROUTER_WEB_PLUGIN;
    expect(searx).not.toHaveBeenCalled();
  });
});
