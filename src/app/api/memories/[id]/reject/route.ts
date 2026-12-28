import { z } from "zod";
import { route } from "@/server/http";
import { rejectMemory } from "@/server/memory";

export const dynamic = "force-dynamic";

export const POST = route<{ id: string }>(async ({ params }) => rejectMemory(z.string().uuid().parse(params.id)));
