import { route } from "@/server/http";
import { createBackup } from "@/server/data";

export const dynamic = "force-dynamic";

/** POST /api/data/backup → { path, bytes } (written to data/backups; older backups beyond the retention limit are pruned) */
export const POST = route(async () => {
  const b = await createBackup();
  return { path: b.path, name: b.name, bytes: b.bytes, pruned: b.pruned };
}, { rateLimit: 6 });
