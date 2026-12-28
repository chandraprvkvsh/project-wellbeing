import { runMigrations } from "@/server/db/migrate";
import { closePool } from "@/server/db";

runMigrations()
  .then(() => closePool())
  .catch(async (e) => {
    console.error(e);
    await closePool().catch(() => undefined);
    process.exit(1);
  });
