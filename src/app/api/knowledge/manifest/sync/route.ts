import { route } from "@/server/http";
import { syncManifest } from "@/server/rag";

export const dynamic = "force-dynamic";

export const POST = route(async () => syncManifest());
