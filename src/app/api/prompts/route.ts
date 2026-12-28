import { route } from "@/server/http";
import { listPromptNames, promptDto } from "@/server/orchestrator/prompt-admin";

export const dynamic = "force-dynamic";

export const GET = route(async () => {
  const names = await listPromptNames();
  return { prompts: await Promise.all(names.map(promptDto)) };
});
