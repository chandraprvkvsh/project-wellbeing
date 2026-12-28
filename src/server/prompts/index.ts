import fs from "node:fs/promises";
import path from "node:path";
import { env } from "@/server/config";
import { getPreference } from "@/server/settings";

/**
 * Modular prompt components live in /prompts/*.md. A user can override any of them from the UI; overrides are
 * stored in `preferences` under `prompt.<name>` and win over the file on disk.
 */
export const PROMPT_NAMES = [
  "system",
  "advisor",
  "context-retrieval",
  "memory",
  "rag",
  "web-research",
  "safety",
  "context-extraction",
  "memory-extraction",
  "summarization",
  "query-analysis",
  "rerank",
] as const;
export type PromptName = (typeof PROMPT_NAMES)[number];

const fileCache = new Map<string, { mtimeMs: number; text: string }>();

export async function loadDefaultPrompt(name: string): Promise<string> {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`Invalid prompt name: ${name}`);
  const file = path.join(env().PROMPTS_DIR, `${name}.md`);
  const stat = await fs.stat(file);
  const hit = fileCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs) return hit.text;
  const text = (await fs.readFile(file, "utf8")).trim();
  fileCache.set(file, { mtimeMs: stat.mtimeMs, text });
  return text;
}

/** Prompt text with any user override applied. */
export async function loadPrompt(name: PromptName | (string & {})): Promise<string> {
  const override = await getPreference<string>(`prompt.${name}`);
  if (typeof override === "string" && override.trim()) return override.trim();
  return loadDefaultPrompt(name);
}

/** Replaces `{{var}}` placeholders. Unknown variables render as an empty string. */
export function renderTemplate(template: string, vars: Record<string, string | number | undefined | null> = {}): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k: string) => String(vars[k] ?? ""));
}

export async function composePrompts(names: Array<PromptName | (string & {})>, vars: Record<string, string | number | undefined | null> = {}): Promise<string> {
  const parts = await Promise.all(names.map((n) => loadPrompt(n)));
  return parts.map((p) => renderTemplate(p, vars)).join("\n\n");
}
