import { z } from "zod";
import { route } from "@/server/http";
import { confirmMemory } from "@/server/memory";

export const dynamic = "force-dynamic";

export const POST = route<{ id: string }>(async ({ params }) => confirmMemory(z.string().uuid().parse(params.id)));
