import fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { env, resetEnvCache } from "@/server/config";

const read = (f: string) => fs.readFileSync(f, "utf8");
afterEach(() => { vi.unstubAllEnvs(); resetEnvCache(); });

it("code defaults: web research on; RAG, embeddings and folder watching off", () => {
  for (const k of ["WEB_SEARCH_ENABLED", "RAG_ENABLED", "EMBEDDINGS_ENABLED", "KNOWLEDGE_WATCH"]) { vi.stubEnv(k, undefined as never); delete process.env[k]; }
  resetEnvCache();
  expect(env().WEB_SEARCH_ENABLED).toBe(true);
  expect(env().RAG_ENABLED).toBe(false);
  expect(env().EMBEDDINGS_ENABLED).toBe(false);
});

it("docker-compose.yml: web research on, SearXNG started by default, library and embeddings off", () => {
  const c = parse(read("docker-compose.yml"));
  const e = c.services.app.environment;
  expect(e.WEB_SEARCH_ENABLED).toBe("${WEB_SEARCH_ENABLED:-true}");
  expect(e.RAG_ENABLED).toBe("${RAG_ENABLED:-false}");
  expect(e.EMBEDDINGS_ENABLED).toBe("${EMBEDDINGS_ENABLED:-false}");
  expect(e.KNOWLEDGE_WATCH).toBe("${KNOWLEDGE_WATCH:-false}");
  expect(c.services.searxng.profiles).toBeUndefined();
});

it(".env.example: web research on, library and embeddings off", () => {
  const t = read(".env.example");
  expect(t).toMatch(/^WEB_SEARCH_ENABLED=true$/m);
  expect(t).toMatch(/^RAG_ENABLED=false$/m);
  expect(t).toMatch(/^EMBEDDINGS_ENABLED=false$/m);
});

it("README describes a web-research advisor with skills and an optional, off-by-default documents library", () => {
  const t = read("README.md");
  expect(t).toMatch(/web-research advisor with skills/i);
  expect(t).toMatch(/optional private-documents library/i);
  expect(t).not.toMatch(/--profile research/);
});

it("setup guide and compose.secure.yml agree on the secure stack's web search default", () => {
  const compose = parse(read("compose.secure.yml"));
  const flag = JSON.stringify(compose).match(/"WEB_SEARCH_ENABLED":"\$\{WEB_SEARCH_ENABLED:-(true|false)\}"/);
  expect(flag, "compose.secure.yml sets WEB_SEARCH_ENABLED with a default").not.toBeNull();
  const readme = read("docs/SETUP.md");
  const secure = readme.slice(readme.indexOf("The launcher above selects local Ollama"), readme.indexOf("The `secure_vault` named volume"));
  expect(secure.length).toBeGreaterThan(100);
  if (flag![1] === "true") {
    expect(secure).toMatch(/web search is on by default in the secure stack too/i);
    expect(secure).toMatch(/queries leave the vault network/i);
    expect(secure).toMatch(/WEB_SEARCH_ENABLED=false/);
    expect(secure).not.toMatch(/web search is off by default/i);
  } else {
    expect(secure).toMatch(/web search is off by default/i);
  }
});
