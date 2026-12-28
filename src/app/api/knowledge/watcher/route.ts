import { z } from "zod";
import { parseJson, route } from "@/server/http";
import { scanNow, setWatcherPaused, watcherDetails } from "@/server/rag";
import { logger } from "@/server/log";

export const dynamic = "force-dynamic";

/** Folder-watcher status + recent activity: { enabled, folder, lastScanAt, pending, lastError, paused, scanning, events[] }. */
export const GET = route(async () => watcherDetails(40));

const Body = z.object({ action: z.enum(["scan", "pause", "resume"]) });

export const POST = route(async ({ req }) => {
  const { action } = await parseJson(req, Body);
  if (action === "pause") await setWatcherPaused(true);
  else if (action === "resume") await setWatcherPaused(false);
  else void scanNow().catch((e) => logger().warn({ err: (e as Error).message }, "scan now failed")); // runs in the background; the UI polls GET
  return watcherDetails(40);
}, { rateLimit: 30 });
