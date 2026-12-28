import { z } from "zod";
import { AppError } from "@/server/errors";
import { parseJson, route } from "@/server/http";
import { abortRun } from "@/server/orchestrator/runs";
import { deleteConversation, getConversationWithMessages, healStaleStreaming, updateConversation } from "@/server/conversations";
import type { GetConversationResponse } from "@/shared/api";

export const dynamic = "force-dynamic";

const Id = z.string().uuid();
const idOf = (raw: string) => {
  const r = Id.safeParse(raw);
  if (!r.success) throw new AppError("not_found", "Conversation not found.");
  return r.data;
};

export const GET = route<{ id: string }>(async ({ params }): Promise<GetConversationResponse> => {
  const id = idOf(params.id);
  await healStaleStreaming(id);
  const res = await getConversationWithMessages(id);
  if (!res) throw new AppError("not_found", "Conversation not found.");
  return res;
});

export const PATCH = route<{ id: string }>(async ({ req, params }) => {
  const id = idOf(params.id);
  const body = await parseJson(req, z.object({ title: z.string().trim().min(1).max(200).optional(), starred: z.boolean().optional(), archived: z.boolean().optional() }).strict());
  return updateConversation(id, body);
});

export const DELETE = route<{ id: string }>(async ({ params }) => {
  const id = idOf(params.id);
  // a reply may still be streaming into this conversation: stop it cleanly first so nothing is written after the delete
  await abortRun(id);
  await deleteConversation(id);
});
