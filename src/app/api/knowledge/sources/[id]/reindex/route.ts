import { z } from "zod";
import { route } from "@/server/http";
import { reindexSource } from "@/server/rag";

export const dynamic = "force-dynamic";

export const POST = route<{ id: string }>(async ({ params }) => ({ jobId: await reindexSource(z.string().uuid().parse(params.id)) }));
