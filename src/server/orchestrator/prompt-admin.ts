import fs from "node:fs/promises";
import { env } from "@/server/config";
import { loadDefaultPrompt, loadPrompt } from "@/server/prompts";
import { getPreference } from "@/server/settings";
import type { PromptDTO } from "@/shared/api";

export async function listPromptNames(): Promise<string[]> {
  return (await fs.readdir(env().PROMPTS_DIR)).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
}

export async function promptDto(name: string): Promise<PromptDTO> {
  const override = await getPreference<string>(`prompt.${name}`);
  return { name, content: await loadPrompt(name), isOverridden: typeof override === "string" && override.trim().length > 0, defaultContent: await loadDefaultPrompt(name) };
}
