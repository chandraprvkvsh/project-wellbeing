import { route } from "@/server/http";
import { dataStats } from "@/server/data";

export const dynamic = "force-dynamic";

/** GET /api/data/stats */
export const GET = route(async () => dataStats());
