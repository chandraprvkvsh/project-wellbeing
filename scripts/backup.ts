/** npm run backup → writes a timestamped export into data/backups/ and prunes old ones. */
import { closePool } from "@/server/db";
import { createBackup } from "@/server/data";

try {
  process.loadEnvFile(".env");
} catch {
  /* env already provided (Docker) */
}

createBackup()
  .then((b) => console.log(`Backup written: ${b.path} (${(b.bytes / 1024).toFixed(1)} KiB), pruned ${b.pruned} old backup(s).`))
  .then(() => closePool())
  .catch(async (e) => { console.error(e instanceof Error ? e.message : e); await closePool().catch(() => undefined); process.exit(1); });
