// Per-test-file environment. Explicit live runs may load .env; offline runs never read private configuration.
// ALWAYS points the database at an
// isolated test DB and the data dir at a temp folder, so tests can never modify real personal data.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const envPath = path.resolve(__dirname, "..", ".env");
if (process.env.PW_OFFLINE_TESTS !== "1" && fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
}
const dbName = process.env.PW_TEST_DB ?? "wellbeing_test";
process.env.DATABASE_URL = `postgres://wellbeing:wellbeing@${process.env.PW_TEST_DB_HOST ?? "localhost:5432"}/${dbName}`;
const dataDir = path.join(os.tmpdir(), `pw-test-data-${dbName}`);
fs.mkdirSync(dataDir, { recursive: true });
process.env.DATA_DIR = dataDir;
process.env.LOG_LEVEL = process.env.LOG_LEVEL_TEST ?? "warn";
process.env.PROMPTS_DIR ??= path.resolve(__dirname, "..", "prompts");
process.env.KNOWLEDGE_DIR ??= path.resolve(__dirname, "..", "knowledge");
process.env.MIGRATIONS_DIR ??= path.resolve(__dirname, "..", "migrations");

// Legacy tests explicitly exercise the original adapter with fake/no credentials.
process.env.AI_PROVIDER = "openai";
process.env.EMBEDDINGS_ENABLED = "true";
process.env.OPENAI_MODEL ??= "example-model";
process.env.OLLAMA_MODEL ??= "example-model";
process.env.REMOTE_MODEL ??= "example-model";
process.env.OPENROUTER_MODEL ??= "example-model";
process.env.OPENAI_EMBEDDING_MODEL ??= "example-embedding-model";

process.env.WEB_SEARCH_ENABLED = "true"; // Explicit fixture opt-in for web tests; production defaults off.
process.env.RAG_ENABLED = "true";
process.env.KNOWLEDGE_WATCH = "true";

// Offline/legacy tests must never contact a real LLM provider, even when a fixture sets a fake key.
// Provider HTTP tests use loopback fake servers; live checks require an explicit, separately configured environment.
const allowLiveProviders = !!process.env.OPENAI_API_KEY && process.env.PW_OFFLINE_TESTS !== "1";
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!allowLiveProviders && ["api.openai.com", "openrouter.ai"].includes(url.hostname)) {
    return Promise.resolve(new Response(JSON.stringify({ error: { message: "Offline test: provider access blocked", code: "invalid_api_key" } }), { status: 401, headers: { "content-type": "application/json" } }));
  }
  return realFetch(input, init);
}) as typeof fetch;
