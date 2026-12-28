/** npm run maintenance [-- --dry-run]: prune logs/caches, expire temporary memories, rotate logs, enforce backup retention. */
import { closePool } from "@/server/db";
import { runMaintenance } from "@/server/maintenance";

const dryRun = process.argv.includes("--dry-run");
runMaintenance({ dryRun })
  .then((r) => {
    console.log(JSON.stringify(r, null, 2));
    return closePool();
  })
  .catch(async (e) => {
    console.error(e);
    await closePool().catch(() => undefined);
    process.exit(1);
  });
