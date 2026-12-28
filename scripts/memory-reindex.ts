/** npm run memory:reindex — re-embed every memory (after changing the embedding model / clearing vectors). */
import { closePool } from "@/server/db";
import { reindexMemories } from "@/server/memory";

try {
  process.loadEnvFile(".env");
} catch {
  /* env already provided (Docker) */
}

reindexMemories()
  .then((n) => console.log(`[memory:reindex] (re)embedded ${n} memories`))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => closePool());
