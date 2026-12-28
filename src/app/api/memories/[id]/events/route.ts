import { z } from "zod";
import { route } from "@/server/http";
import { getMemory, listMemoryEvents } from "@/server/memory";

export const dynamic = "force-dynamic";

export const GET = route<{ id: string }>(async ({ params }) => {
  const id = z.string().uuid().parse(params.id);
  await getMemory(id);
  return { events: await listMemoryEvents(id) };
});
