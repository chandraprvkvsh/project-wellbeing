import { AppError } from "@/server/errors";
import { route } from "@/server/http";
import { assertSlug, getContextVersion } from "@/server/context";

export const dynamic = "force-dynamic";

export const GET = route<{ slug: string; version: string }>(async ({ params }) => {
  const v = Number.parseInt(params.version, 10);
  if (!Number.isInteger(v) || v < 1) throw new AppError("bad_request", "Invalid version.");
  return getContextVersion(assertSlug(params.slug), v);
});
