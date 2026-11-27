/** Container/dev bootstrap: migrations → context docs → knowledge manifest. Idempotent; safe to run on every start. */
import fs from "node:fs";
import { dataPaths, env } from "@/server/config";
import { closePool } from "@/server/db";
import { runMigrationsWithRetry } from "@/server/db/migrate";

async function main() {
  for (const dir of Object.values(dataPaths())) fs.mkdirSync(dir, { recursive: true });
  // Postgres may still be accepting connections only a moment after its healthcheck: retry briefly.
  await runMigrationsWithRetry({ attempts: 10, delayMs: 2000, log: (m) => console.log(m) });
  // replies left "streaming" by a crash / kill -9 are marked interrupted; an oversized log is rotated
  const { runStartupChecks } = await import("@/server/maintenance");
  const checks = await runStartupChecks();
  if (checks.healedStreaming) console.log(`[bootstrap] marked ${checks.healedStreaming} interrupted repl${checks.healedStreaming === 1 ? "y" : "ies"} from a previous run`);
  const { ensureContextDocs } = await import("@/server/context");
  await ensureContextDocs();
  console.log("[bootstrap] life-context documents ready");
  if (env().AI_PROVIDER !== "openai") return;
  const { syncManifest } = await import("@/server/rag");
  const m = await syncManifest();
  console.log(`[bootstrap] knowledge manifest synced (${m.total} sources, ${m.created} new)`);
}

main()
  .then(() => closePool())
  .catch(async (e) => {
    console.error("[bootstrap] failed", e);
    await closePool().catch(() => undefined);
    process.exit(1);
  });
