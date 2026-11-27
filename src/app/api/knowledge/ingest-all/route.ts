import { route } from "@/server/http";
import { ingestAll, syncManifest } from "@/server/rag";

export const dynamic = "force-dynamic";

/** Syncs the manifest, then queues every available source that is not yet ingested. Runs in the background. */
export const POST = route(
  async () => {
    await syncManifest();
    return ingestAll();
  },
  { rateLimit: 10 },
);
