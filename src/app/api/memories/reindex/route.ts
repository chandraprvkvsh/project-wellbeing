import { route } from "@/server/http";
import { reindexMemories } from "@/server/memory";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const POST = route(async () => ({ reindexed: await reindexMemories() }), { rateLimit: 10 });
