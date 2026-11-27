// Runs the test suite the way CI does: no OpenAI key, live-API tests excluded automatically (see vitest.config.mts).
// Cross-platform (no `VAR= cmd` shell syntax).   npm run test:offline
import { spawnSync } from "node:child_process";

const env = { ...process.env, PW_OFFLINE_TESTS: "1", OPENAI_API_KEY: "", PW_TEST_DB: process.env.PW_TEST_DB ?? "wellbeing_test_offline" };
const r = spawnSync("npx", ["vitest", "run", ...process.argv.slice(2)], { stdio: "inherit", env, shell: process.platform === "win32" });
process.exit(r.status ?? 1);
