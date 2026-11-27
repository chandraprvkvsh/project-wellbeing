import { route } from "@/server/http";
import { listBackups } from "@/server/data";

export const dynamic = "force-dynamic";

/** GET /api/data/backups → { backups: [{ name, bytes, createdAt }] } */
export const GET = route(async () => ({ backups: await listBackups() }));
