import { z } from "zod";
import { parseJson, parseQuery, route } from "@/server/http";
import { createConversation, listConversations, healStaleStreaming } from "@/server/conversations";
import type { ListConversationsResponse } from "@/shared/api";

export const dynamic = "force-dynamic";

const bool = z.enum(["true", "false", "all"]).optional();
const ListQuery = z.object({ q: z.string().max(200).optional(), archived: bool, starred: bool, limit: z.coerce.number().int().min(1).max(500).optional() });

export const GET = route(async ({ req }): Promise<ListConversationsResponse> => {
  const q = parseQuery(req, ListQuery);
  await healStaleStreaming();
  const conversations = await listConversations({
    q: q.q,
    archived: q.archived === "all" ? undefined : q.archived === "true",
    starred: q.starred === "true" ? true : undefined,
    limit: q.limit,
  });
  return { conversations };
});

export const POST = route(async ({ req }) => {
  const body = await parseJson(req, z.object({ title: z.string().trim().min(1).max(200).optional() }).strict().default({}));
  return createConversation(body.title);
});
