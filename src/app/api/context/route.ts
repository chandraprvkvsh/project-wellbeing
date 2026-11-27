import { route } from "@/server/http";
import { listContextDocs } from "@/server/context";

export const dynamic = "force-dynamic";

export const GET = route(async () => ({ docs: await listContextDocs() }));
