import { z } from "zod";
import { route, parseJson } from "@/server/http";
import { supersedeMemory } from "@/server/memory";

export const dynamic = "force-dynamic";

const Body = z.object({ content: z.string().min(1).max(4000) }).strict();
export const POST = route<{ id: string }>(async ({ req, params }) => supersedeMemory(z.string().uuid().parse(params.id), (await parseJson(req, Body)).content));
