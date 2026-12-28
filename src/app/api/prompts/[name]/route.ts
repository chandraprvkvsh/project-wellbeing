import { z } from "zod";
import { AppError } from "@/server/errors";
import { parseJson, route } from "@/server/http";
import { deletePreference, setPreference } from "@/server/settings";
import { listPromptNames, promptDto } from "@/server/orchestrator/prompt-admin";

export const dynamic = "force-dynamic";

async function validName(name: string): Promise<string> {
  if (!/^[a-z0-9-]+$/.test(name) || !(await listPromptNames()).includes(name)) throw new AppError("not_found", "Unknown prompt.");
  return name;
}

export const GET = route<{ name: string }>(async ({ params }) => promptDto(await validName(params.name)));

export const PUT = route<{ name: string }>(async ({ req, params }) => {
  const name = await validName(params.name);
  const { content } = await parseJson(req, z.object({ content: z.string().trim().min(1).max(30_000) }).strict());
  await setPreference(`prompt.${name}`, content);
  return promptDto(name);
});

/** DELETE resets the prompt to the shipped default. */
export const DELETE = route<{ name: string }>(async ({ params }) => {
  const name = await validName(params.name);
  await deletePreference(`prompt.${name}`);
  return promptDto(name);
});
