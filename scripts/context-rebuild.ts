/** npm run context:rebuild — re-sync data/context/*.md with the DB and rebuild the section index + embeddings. */
import { closePool } from "@/server/db";
import { ensureContextDocs, reindexContext } from "@/server/context";

try {
  process.loadEnvFile(".env");
} catch {
  /* env already provided (Docker) */
}

(async () => {
  await ensureContextDocs(true);
  const n = await reindexContext();
  console.log(`[context:rebuild] re-indexed ${n} sections across the 20 context documents`);
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => closePool());
