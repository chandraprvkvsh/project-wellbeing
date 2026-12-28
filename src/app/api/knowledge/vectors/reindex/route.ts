import { route } from "@/server/http";
import { reindexVectors } from "@/server/rag";

export const dynamic = "force-dynamic";
export const maxDuration = 600;

/** Maintenance: rebuild the HNSW vector index without blocking searches (use after deleting lots of books). */
export const POST = route(async () => reindexVectors(), { rateLimit: 3 });
