import { route } from "@/server/http";
import { assertSlug, listContextVersions } from "@/server/context";

export const dynamic = "force-dynamic";

export const GET = route<{ slug: string }>(async ({ params }) => ({ versions: await listContextVersions(assertSlug(params.slug)) }));
