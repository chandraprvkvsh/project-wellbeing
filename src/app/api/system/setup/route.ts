import { z } from "zod";
import { route, parseJson } from "@/server/http";
import { setPreference } from "@/server/settings";

export const dynamic = "force-dynamic";

const Body = z.object({ completed: z.boolean() });

/** POST /api/system/setup — remember whether the first-run guide was finished (or re-open it with completed:false). */
export const POST = route(async ({ req }) => {
  const { completed } = await parseJson(req, Body);
  await setPreference("setup", { completed, completedAt: completed ? new Date().toISOString() : null });
  return { completed };
});
