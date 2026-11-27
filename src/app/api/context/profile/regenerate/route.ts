import { route } from "@/server/http";
import { regenerateProfileSummary } from "@/server/context";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const POST = route(async () => regenerateProfileSummary(), { rateLimit: 20 });
