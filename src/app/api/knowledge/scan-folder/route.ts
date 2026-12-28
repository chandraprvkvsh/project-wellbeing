import { z } from "zod";
import { AppError } from "@/server/errors";
import { parseJson, parseQuery, route } from "@/server/http";
import { getFolderScan, latestFolderScan, startFolderScan } from "@/server/rag";

export const dynamic = "force-dynamic";

const Body = z.object({
  unknown: z.enum(["private", "public", "skip"]).default("private"),
  acceptFuzzy: z.boolean().default(false),
  retryFailed: z.boolean().default(false),
  dryRun: z.boolean().default(false),
});

/** POST → starts a scan of knowledge/sources in the background; returns { id } to poll. */
export const POST = route(
  async ({ req }) => {
    const body = await parseJson(req, Body.partial().transform((b) => Body.parse(b)));
    return startFolderScan(body);
  },
  { rateLimit: 10 },
);

const Q = z.object({ id: z.string().uuid().optional() });

/** GET ?id= → scan job { status, progress{total,done,current,etaSeconds}, report }; without id → the most recent scan (or null). */
export const GET = route(async ({ req }) => {
  const { id } = parseQuery(req, Q);
  const job = id ? await getFolderScan(id) : await latestFolderScan();
  if (id && !job) throw new AppError("not_found", "Scan not found.");
  return { scan: job };
});
