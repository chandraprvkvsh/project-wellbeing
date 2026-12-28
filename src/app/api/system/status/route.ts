import fs from "node:fs/promises";
import { aiConfigured, aiEnvConfig, embeddingsEnabled } from "@/server/ai/config";
import { dataPaths, env, LOCAL_USER_ID } from "@/server/config";
import { freeDiskBytes } from "@/server/util/disk";
import { query, queryOne } from "@/server/db";
import { route } from "@/server/http";
import { getPreference } from "@/server/settings";
import { bodyPreview } from "@/lib/format";
import type { SystemStatusDTO } from "@/shared/api";
import { CONTEXT_DOC_TITLES, type ContextDocSlug } from "@/shared/types";

export const dynamic = "force-dynamic";

const LOW_DISK_GB = 3;

async function count(sql: string, params: unknown[] = []): Promise<number> {
  try {
    return Number((await queryOne<{ n: string }>(sql, params))?.n ?? 0);
  } catch {
    return 0;
  }
}

async function freeDiskGb(): Promise<number | null> {
  // Shared helper: measures the bind-mounted data folders (the container root would report the Docker VM's disk).
  const d = await freeDiskBytes();
  return d ? Math.round((d.free / 1024 ** 3) * 10) / 10 : null;
}

async function watcher(): Promise<SystemStatusDTO["knowledge"]["watcher"]> {
  try {
    const mod = (await import("@/server/rag")) as unknown as { watcherStatus?: () => Promise<SystemStatusDTO["knowledge"]["watcher"]> | SystemStatusDTO["knowledge"]["watcher"] };
    return mod.watcherStatus ? await mod.watcherStatus() : null;
  } catch {
    return null;
  }
}

/** GET /api/system/status — one cheap aggregate for onboarding, the home checklist and sidebar badges. Never calls OpenAI. */
export const GET = route(async () => {
  let db = false;
  let pgvector = false;
  let migrations = 0;
  try {
    await query("SELECT 1");
    db = true;
    pgvector = (await query("SELECT 1 FROM pg_extension WHERE extname = 'vector'")).rowCount === 1;
    migrations = await count("SELECT count(*) AS n FROM schema_migrations");
  } catch {
    /* reported through flags */
  }

  const cfg = aiEnvConfig();
  const docs = db
    ? (await query<{ domain: string; content: string }>("SELECT domain, content FROM life_context_documents WHERE user_id = $1", [LOCAL_USER_ID]).catch(() => ({ rows: [] }))).rows
    : [];
  const docsWithContent = docs.filter((d) => bodyPreview(d.content, CONTEXT_DOC_TITLES[d.domain as ContextDocSlug] ?? d.domain).length > 0).length;

  const batch = db
    ? await queryOne<{ batch_id: string }>("SELECT batch_id FROM context_candidates WHERE user_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1", [LOCAL_USER_ID]).catch(() => null)
    : null;
  const freeGb = await freeDiskGb();
  const setup = ((await getPreference<{ completed?: boolean; completedAt?: string }>("setup").catch(() => null)) ?? {}) as { completed?: boolean; completedAt?: string };

  const body: SystemStatusDTO = {
    instance: env().SECURE_INSTANCE_NAME || undefined,
    openai: { provider: cfg.provider, ...(cfg.provider === 'remote' ? { contextWindow: env().REMOTE_CONTEXT_WINDOW, maxOutputTokens: env().REMOTE_MAX_OUTPUT_TOKENS } : {}), embeddingsEnabled: embeddingsEnabled(), configured: aiConfigured(), model: cfg.model, utilityModel: cfg.utilityModel, transcribeModel: "disabled", embeddingModel: embeddingsEnabled() ? cfg.embeddingModel : "disabled" },
    db: { ok: db, pgvector, migrations },
    disk: { freeGb, warn: freeGb !== null && freeGb < LOW_DISK_GB },
    knowledge: {
      sources: await count("SELECT count(*) AS n FROM knowledge_sources WHERE visibility = 'USER_PRIVATE' OR ingestion_status <> 'not_ingested'"),
      indexedSources: await count("SELECT count(*) AS n FROM knowledge_sources WHERE ingestion_status = 'ingested'"),
      chunks: await count("SELECT count(*) AS n FROM knowledge_chunks"),
      watcher: await watcher(),
    },
    context: { docsWithContent, memories: await count("SELECT count(*) AS n FROM memories WHERE status = 'active'") },
    chat: { conversations: await count("SELECT count(*) AS n FROM conversations"), messages: await count("SELECT count(*) AS n FROM messages WHERE role = 'user'") },
    inbox: {
      memoryCandidates: await count("SELECT count(*) AS n FROM memories WHERE status = 'candidate'"),
      contextCandidates: await count("SELECT count(*) AS n FROM context_candidates WHERE user_id = $1 AND status = 'pending'", [LOCAL_USER_ID]),
      contextBatchId: batch?.batch_id ?? null,
    },
    setup: { completed: setup.completed === true, completedAt: setup.completedAt ?? null },
  };
  return body;
});
