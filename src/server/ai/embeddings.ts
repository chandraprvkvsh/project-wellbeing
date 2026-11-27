import { query, queryRows, toVectorLiteral, parseVector } from "@/server/db";
import { logger } from "@/server/log";
import { AppError } from "@/server/errors";
import { sha256 } from "@/server/util/hash";
import { withRetry } from "@/server/util/retry";
import OpenAI from "openai";
import { aiEnvConfig, embeddingsEnabled } from "@/server/ai/config";
import { classifyAiError, notConfiguredError } from "@/server/ai/errors";
import { redactSecrets } from "@/server/util/sanitize";
import { EMBEDDING_DIMENSIONS_DB } from "@/server/config";

export type EmbeddingOwnerType = "knowledge_chunk" | "memory" | "context_document" | "conversation_summary" | "message" | "goal" | "note";

const MAX_CHARS = 24_000; // ≈ 6k tokens; well under the model's 8191-token input limit
const BATCH = 64;

let client: OpenAI | undefined;
function getClient(): OpenAI {
  const cfg = aiEnvConfig();
  if (!cfg.apiKey) throw notConfiguredError();
  client ??= new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseURL, maxRetries: 0, timeout: 120_000 });
  return client;
}

function cacheKey(text: string): string {
  const { embeddingModel, embeddingDimensions } = aiEnvConfig();
  return sha256(`${embeddingModel}|${embeddingDimensions}|${text}`);
}

/**
 * THE embedding service. Every embedding in the app goes through here.
 * - de-duplicates identical text via `embedding_cache` (cost control)
 * - batches requests, retries with exponential backoff
 * - throws AppError("embedding_failed") so callers can queue a retry
 */
export async function embedTexts(texts: string[]): Promise<number[][]> {
  if (!embeddingsEnabled()) throw new AppError("bad_request", "Embeddings are disabled in text-only mode.");
  const cfg = aiEnvConfig();
  if (cfg.embeddingDimensions !== EMBEDDING_DIMENSIONS_DB) {
    throw new AppError("internal", `OPENAI_EMBEDDING_DIMENSIONS must equal ${EMBEDDING_DIMENSIONS_DB} (database column size).`);
  }
  const started = performance.now();
  const clipped = texts.map((t) => (t.length > MAX_CHARS ? t.slice(0, MAX_CHARS) : t) || " ");
  const keys = clipped.map(cacheKey);
  const uniqueKeys = [...new Set(keys)];
  const cached = new Map<string, number[]>();
  if (uniqueKeys.length) {
    const rows = await queryRows<{ content_hash: string; embedding: string }>(
      "SELECT content_hash, embedding::text AS embedding FROM embedding_cache WHERE model = $1 AND content_hash = ANY($2::text[])",
      [cfg.embeddingModel, uniqueKeys],
    );
    for (const r of rows) cached.set(r.content_hash, parseVector(r.embedding));
  }
  const missing: Array<{ key: string; text: string }> = [];
  const seen = new Set<string>();
  clipped.forEach((text, i) => {
    const key = keys[i];
    if (!cached.has(key) && !seen.has(key)) {
      seen.add(key);
      missing.push({ key, text });
    }
  });

  for (let i = 0; i < missing.length; i += BATCH) {
    const batch = missing.slice(i, i + BATCH);
    let data: Array<{ index: number; embedding: number[] }>;
    try {
      const res = await withRetry(() => getClient().embeddings.create({ model: cfg.embeddingModel, input: batch.map((b) => b.text), dimensions: cfg.embeddingDimensions }), {
        retries: 4,
        baseMs: 800,
      });
      data = res.data;
    } catch (e) {
      if (e instanceof AppError) throw e;
      logger().warn({ err: redactSecrets((e as Error).message) }, "embedding request failed");
      // A bad key or an empty balance is not "will be retried" — say what is actually wrong.
      const classified = classifyAiError(e, { model: cfg.embeddingModel });
      if (classified.code === "ai_auth_failed" || classified.code === "ai_quota_exceeded") throw classified;
      throw new AppError("embedding_failed", "Embedding generation failed; it will be retried.", { detail: redactSecrets((e as Error).message) });
    }
    for (const d of data) {
      const b = batch[d.index];
      cached.set(b.key, d.embedding);
      await query("INSERT INTO embedding_cache (content_hash, model, embedding) VALUES ($1, $2, $3::vector) ON CONFLICT DO NOTHING", [b.key, cfg.embeddingModel, toVectorLiteral(d.embedding)]);
    }
  }
  logger().info({ texts: texts.length, embedded: missing.length, cacheHits: texts.length - missing.length, ms: Math.round(performance.now() - started) }, "embeddings");
  return keys.map((k) => cached.get(k)!);
}

export async function embedQuery(text: string): Promise<number[]> {
  return (await embedTexts([text]))[0];
}

export interface EmbedItem {
  ownerType: EmbeddingOwnerType;
  ownerId: string;
  text: string;
}

/** Embed + upsert into `embeddings`. Skips rows whose content hash is unchanged. Returns number (re)embedded. */
export async function embedAndStore(items: EmbedItem[]): Promise<number> {
  if (!embeddingsEnabled() || !items.length) return 0;
  const cfg = aiEnvConfig();
  const hashes = items.map((i) => sha256(i.text));
  const existing = await queryRows<{ owner_type: string; owner_id: string; content_hash: string; model: string }>(
    "SELECT owner_type, owner_id, content_hash, model FROM embeddings WHERE (owner_type, owner_id) IN (SELECT * FROM unnest($1::text[], $2::uuid[]))",
    [items.map((i) => i.ownerType), items.map((i) => i.ownerId)],
  );
  const current = new Map(existing.map((r) => [`${r.owner_type}:${r.owner_id}`, r]));
  const todo = items.filter((it, i) => {
    const r = current.get(`${it.ownerType}:${it.ownerId}`);
    return !r || r.content_hash !== hashes[i] || r.model !== cfg.embeddingModel;
  });
  if (!todo.length) return 0;
  const vectors = await embedTexts(todo.map((t) => t.text));
  for (let i = 0; i < todo.length; i++) {
    const t = todo[i];
    await query(
      `INSERT INTO embeddings (owner_type, owner_id, content_hash, model, embedding) VALUES ($1, $2, $3, $4, $5::vector)
       ON CONFLICT (owner_type, owner_id) DO UPDATE SET content_hash = EXCLUDED.content_hash, model = EXCLUDED.model, embedding = EXCLUDED.embedding, created_at = now()`,
      [t.ownerType, t.ownerId, sha256(t.text), cfg.embeddingModel, toVectorLiteral(vectors[i])],
    );
  }
  return todo.length;
}

export async function deleteEmbeddings(ownerType: EmbeddingOwnerType, ownerIds: string[]): Promise<void> {
  if (!ownerIds.length) return;
  await query("DELETE FROM embeddings WHERE owner_type = $1 AND owner_id = ANY($2::uuid[])", [ownerType, ownerIds]);
}
