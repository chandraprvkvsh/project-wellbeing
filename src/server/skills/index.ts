import fs from "node:fs/promises";
import path from "node:path";
import { env } from "@/server/config";
import type { QueryAnalysis } from "@/shared/types";

/** Reviewed, local procedures selected by domain; no embeddings, downloaded code or model-controlled paths. */
export function selectSkills(analysis: Pick<QueryAnalysis, "domains" | "intent">): string[] {
  const names = ["life-planning"];
  const has = (...domains: string[]) => analysis.domains.some((d) => domains.includes(d));
  if (has("career", "business", "learning", "productivity")) names.push("work-decisions");
  if (has("health", "fitness", "habits") || analysis.intent === "emotional_support") names.push("habits-and-recovery");
  if (has("health", "fitness")) names.push("health");
  if (has("relationships", "family")) names.push("relationships");
  if (has("finance")) names.push("money-decisions");
  if (['factual', 'learning'].includes(analysis.intent)) names.push('research-and-verify-a-claim');
  if (['advice', 'decision', 'planning', 'reflection', 'emotional_support'].includes(analysis.intent)) names.push('advice-review');
  return names;
}
const packagedSkills = new Map<string, Promise<string>>();
const packagedPlaybooks = new Map<string, Promise<string>>();
const body = (text: string) => text.replace(/^---\n[\s\S]*?\n---\n/, "").trim();

/** The longer playbooks add reasoning frames, pitfalls and examples. They need room, so they load only when the model
 * has a large context: a remote or hosted provider, or a local model run with OLLAMA_NUM_CTX of 32768 or more. The
 * default small local profile (4096) keeps the compact procedures only. */
export function playbooksEnabled(): boolean {
  const e = env();
  return e.AI_PROVIDER !== "ollama" || e.OLLAMA_NUM_CTX >= 32768;
}

export async function skillInstructions(analysis: Pick<QueryAnalysis, "domains" | "intent">, full: boolean = playbooksEnabled()): Promise<string> {
  const parts = await Promise.all(selectSkills(analysis).map(async (name) => {
    if (!packagedSkills.has(name)) packagedSkills.set(name, fs.readFile(path.join(process.cwd(), "skills", name, "SKILL.md"), "utf8").then(body).catch(err => { packagedSkills.delete(name); throw err; })); // a failed read must not be cached
    const core = await packagedSkills.get(name)!;
    if (!full) return core;
    if (!packagedPlaybooks.has(name)) packagedPlaybooks.set(name, fs.readFile(path.join(process.cwd(), "skills", name, "PLAYBOOK.md"), "utf8").then(body).catch(() => "")); // optional file
    const more = await packagedPlaybooks.get(name)!;
    return more ? `${core}\n\n${more}` : core;
  }));
  return parts.join("\n\n");
}
