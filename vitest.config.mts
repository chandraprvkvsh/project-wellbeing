import { configDefaults, defineConfig } from "vitest/config";
import fs from "node:fs";
import path from "node:path";

// Tests that call the real OpenAI API (embeddings / LLM) and have no offline fallback. Without OPENAI_API_KEY they are
// excluded (CI, forks, contributors without a key); with a key everything runs. Self-skipping *-live tests are not listed.
const NEEDS_OPENAI = [
  "tests/rag/rag-pipeline.test.ts",
  "tests/integration/rag-live-*.test.ts",
  "tests/integration/rag-folder-repair.test.ts",
  "tests/integration/rag-api-management.test.ts",
  "tests/integration/rag-folder.test.ts",
  "tests/integration/rag-api.test.ts",
  "tests/integration/conversation-memory.test.ts",
  "tests/integration/memory-lifecycle.test.ts",
  "tests/integration/context-extraction.test.ts",
  "tests/integration/context-docs.test.ts",
  "tests/integration/context-memory-routes.test.ts",
  "tests/integration/personalization.test.ts",
  "tests/integration/chat-tools.test.ts",
];
const hasKey = process.env.PW_OFFLINE_TESTS !== "1" && !!(process.env.OPENAI_API_KEY ?? readKeyFromDotEnv());
function readKeyFromDotEnv(): string {
  try {
    const m = fs.readFileSync(path.resolve(import.meta.dirname, ".env"), "utf8").match(/^OPENAI_API_KEY=(.+)$/m);
    return m ? m[1].trim() : "";
  } catch {
    return "";
  }
}

export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: {
    include: ["tests/unit/**/*.test.ts", "tests/integration/**/*.test.ts", "tests/rag/**/*.test.ts"],
    exclude: hasKey ? configDefaults.exclude : [...configDefaults.exclude, ...NEEDS_OPENAI],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    setupFiles: ["tests/setup.ts"],
    globalSetup: ["tests/global-setup.ts"],
  },
});
