import { aiEnvConfig } from "@/server/ai/config";
import { z } from "zod";
import { env, LOCAL_USER_ID } from "@/server/config";
import { queryOne, query } from "@/server/db";
import { isValidTimezone } from "@/server/util/time";

/** User-changeable runtime settings, persisted in `preferences` under key `settings`. Env supplies defaults. */
export const SettingsSchema = z.object({
  model: z.string().min(1),
  reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh"]),
  webSearchEnabled: z.boolean(),
  /** auto: the model picks quick/deep per question; otherwise forced. */
  researchDepth: z.enum(["auto", "quick", "deep"]),
  ragEnabled: z.boolean(),
  personalContextEnabled: z.boolean(),
  memoryEnabled: z.boolean(),
  autoSaveMemory: z.boolean(),
  debugMode: z.boolean(),
  showSources: z.boolean(),
  theme: z.enum(["system", "light", "dark"]),
  /** IANA timezone used for "today"/relative dates when the browser does not send one. Empty = server default. */
  timezone: z.string().max(64).refine((v) => v === "" || isValidTimezone(v), { message: "Unknown timezone (use an IANA name such as Europe/Berlin)." }),
  maxRetrievalCandidates: z.number().int().min(5).max(200),
  maxRerankCandidates: z.number().int().min(3).max(100),
  maxContextChunks: z.number().int().min(1).max(30),
});
export type Settings = z.infer<typeof SettingsSchema>;

export function defaultSettings(): Settings {
  const e = env();
  return {
    model: aiEnvConfig().model,
    reasoningEffort: e.OPENAI_REASONING_EFFORT,
    webSearchEnabled: e.WEB_SEARCH_ENABLED,
    researchDepth: e.AI_PROVIDER === "remote" ? "deep" : "auto",
    ragEnabled: e.AI_PROVIDER === "openai" && e.RAG_ENABLED,
    personalContextEnabled: true,
    memoryEnabled: true,
    autoSaveMemory: false,
    debugMode: false,
    showSources: true,
    theme: "system",
    timezone: "",
    maxRetrievalCandidates: e.MAX_RETRIEVAL_CANDIDATES,
    maxRerankCandidates: e.MAX_RERANK_CANDIDATES,
    maxContextChunks: e.MAX_CONTEXT_CHUNKS,
  };
}

export async function getSettings(): Promise<Settings> {
  const row = await queryOne<{ value: Partial<Settings> }>("SELECT value FROM preferences WHERE user_id = $1 AND key = 'settings'", [LOCAL_USER_ID]);
  const merged = { ...defaultSettings(), ...(row?.value ?? {}) };
  const parsed = SettingsSchema.safeParse(merged);
  const settings = parsed.success ? parsed.data : defaultSettings();
  if (env().AI_PROVIDER !== "openai") settings.ragEnabled = false;
  if (env().AI_PROVIDER === "remote") { settings.model = aiEnvConfig().model; settings.reasoningEffort = "none"; }
  return settings;
}

export async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  const current = await getSettings();
  const next = SettingsSchema.parse({ ...current, ...patch });
  if (env().AI_PROVIDER !== "openai") next.ragEnabled = false;
  if (env().AI_PROVIDER === "remote") { next.model = aiEnvConfig().model; next.reasoningEffort = "none"; }
  await query(
    `INSERT INTO preferences (user_id, key, value) VALUES ($1, 'settings', $2::jsonb)
     ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [LOCAL_USER_ID, JSON.stringify(next)],
  );
  return next;
}

// ---- generic preference KV (advice.*, prompt.*) ----------------------------------------------
export async function getPreference<T = unknown>(key: string): Promise<T | null> {
  const row = await queryOne<{ value: T }>("SELECT value FROM preferences WHERE user_id = $1 AND key = $2", [LOCAL_USER_ID, key]);
  return row?.value ?? null;
}
export async function setPreference(key: string, value: unknown): Promise<void> {
  await query(
    `INSERT INTO preferences (user_id, key, value) VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [LOCAL_USER_ID, key, JSON.stringify(value)],
  );
}
export async function deletePreference(key: string): Promise<void> {
  await query("DELETE FROM preferences WHERE user_id = $1 AND key = $2", [LOCAL_USER_ID, key]);
}
