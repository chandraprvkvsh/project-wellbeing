import { route } from "@/server/http";
import { assertSlug, regenerateContextDoc } from "@/server/context";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const POST = route<{ slug: string }>(async ({ params }) => regenerateContextDoc(assertSlug(params.slug)), { rateLimit: 20 });
