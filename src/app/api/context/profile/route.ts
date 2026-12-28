import { route } from "@/server/http";
import { getProfileSummary } from "@/server/context";

export const dynamic = "force-dynamic";

export const GET = route(async () => getProfileSummary());
