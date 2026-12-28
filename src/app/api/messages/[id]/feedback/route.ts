import { z } from "zod";
import { AppError } from "@/server/errors";
import { parseJson, route } from "@/server/http";
import { removeFeedback, setFeedback } from "@/server/conversations";

export const dynamic = "force-dynamic";

const uuid = (raw: string) => {
  if (!z.string().uuid().safeParse(raw).success) throw new AppError("not_found", "Message not found.");
  return raw;
};

export const POST = route<{ id: string }>(async ({ req, params }) => {
  const body = await parseJson(req, z.object({ rating: z.enum(["up", "down"]), comment: z.string().max(2000).optional() }).strict());
  await setFeedback(uuid(params.id), body.rating, body.comment);
});

export const DELETE = route<{ id: string }>(async ({ params }) => {
  await removeFeedback(uuid(params.id));
});
