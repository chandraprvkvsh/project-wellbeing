import type { PoolClient } from "pg";
import { aiEnvConfig, embedQuery } from "@/server/ai";
import { env } from "@/server/config";
import { pool, toVectorLiteral } from "@/server/db";
import { logger } from "@/server/log";
import type { RawHit } from "@/server/rag/types";
import type { Visibility } from "@/shared/types";

export interface SearchFilters {
  categories?: string[];
  visibility?: Visibility[];
  sourceIds?: string[];
}

export type SearchMode = "hybrid" | "vector" | "lexical";

/** Fusion parameters (reciprocal-rank fusion). Mutable on purpose: the evaluation harness sweeps them (see `npm run rag:evaluate`). */
export const fusionConfig = { k: 60, wVector: 0.6, wLexical: 0.4 };

const COLUMNS = `c.id AS chunk_id, c.document_id, c.source_id, c.chunk_index, c.content, c.title, c.author, c.chapter, c.section,
  c.publication_year, c.doc_type, c.visibility, c.suspicious, dp.id AS duplicate_of, s.title AS source_title, s.source_type, s.category, s.authority, s.license, s.tier`;

/** Retrieval only ever sees sources that are enabled and not (soft-)deleted. */
const ACTIVE = "s.enabled AND s.deleted_at IS NULL";
/** A source counts as "another edition" only while the preferred copy is itself searchable (otherwise this copy is the one to use). */
const DUP_JOIN = "LEFT JOIN knowledge_sources dp ON dp.id = s.duplicate_of AND dp.enabled AND dp.deleted_at IS NULL";

interface Row {
  chunk_id: string; document_id: string; source_id: string; chunk_index: number; content: string; title: string; author: string | null;
  chapter: string | null; section: string | null; publication_year: number | null; doc_type: string | null; visibility: Visibility;
  suspicious: boolean; duplicate_of: string | null;
  source_title: string; source_type: string; category: string; authority: number; license: string | null; tier: number | null; score?: number;
}

function toHit(r: Row): RawHit {
  return {
    chunkId: r.chunk_id, documentId: r.document_id, sourceId: r.source_id, chunkIndex: r.chunk_index, content: r.content,
    title: r.title, author: r.author, chapter: r.chapter, section: r.section, publicationYear: r.publication_year, docType: r.doc_type,
    visibility: r.visibility, suspicious: !!r.suspicious, duplicate: !!r.duplicate_of, sourceTitle: r.source_title, sourceType: r.source_type, category: r.category, authority: Number(r.authority),
    license: r.license, tier: r.tier, vectorScore: null, lexicalScore: null, vectorRank: null, lexicalRank: null, fusedScore: 0,
  };
}

function filterSql(filters: SearchFilters | undefined, params: unknown[]): string {
  const parts: string[] = [ACTIVE];
  if (filters?.categories?.length) {
    params.push(filters.categories);
    parts.push(`s.category = ANY($${params.length}::text[])`);
  }
  if (filters?.visibility?.length) {
    params.push(filters.visibility);
    parts.push(`c.visibility = ANY($${params.length}::text[])`);
  }
  if (filters?.sourceIds?.length) {
    params.push(filters.sourceIds);
    parts.push(`c.source_id = ANY($${params.length}::uuid[])`);
  }
  return parts.length ? " AND " + parts.join(" AND ") : "";
}

/** Safe OR-tsquery from free text: alphanumeric tokens only (Postgres drops English stop words itself). */
export function buildOrTsQuery(text: string): string | null {
  const tokens = [...new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length >= 3))].slice(0, 24);
  return tokens.length ? tokens.join(" | ") : null;
}

/** OR-tsquery for the 'simple' configuration: any script (Cyrillic, CJK words separated by spaces, Arabic …), no stemming. */
export function buildSimpleTsQuery(text: string): string | null {
  const tokens = [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 2))].slice(0, 24);
  return tokens.length ? tokens.map((t) => `'${t.replace(/'/g, "''")}'`).join(" | ") : null;
}

export async function vectorSearch(embedding: number[], filters: SearchFilters | undefined, limit: number): Promise<RawHit[]> {
  const client: PoolClient = await pool().connect();
  try {
    await client.query("BEGIN");
    // With metadata filters HNSW can under-return; iterative scan keeps scanning until `limit` rows pass the filter.
    // 40–200 is the useful range: above ~200 the planner may abandon the index for a sequential scan.
    await client.query(`SET LOCAL hnsw.ef_search = ${Math.max(10, Math.min(1000, Math.floor(env().HNSW_EF_SEARCH)))}`).catch(() => undefined);
    await client.query("SET LOCAL hnsw.iterative_scan = relaxed_order").catch(() => undefined);
    // Vectors from another embedding model are not comparable: only the current model's vectors take part (stale ones are flagged "needs re-embedding").
    const params: unknown[] = [toVectorLiteral(embedding), limit, aiEnvConfig().embeddingModel];
    const f = filterSql(filters, params);
    const res = await client.query<Row>(
      `SELECT * FROM (
         SELECT ${COLUMNS}, 1 - (e.embedding <=> $1::vector) AS score
         FROM embeddings e JOIN knowledge_chunks c ON c.id = e.owner_id JOIN knowledge_sources s ON s.id = c.source_id ${DUP_JOIN}
         WHERE e.owner_type = 'knowledge_chunk' AND e.model = $3${f}
         ORDER BY e.embedding <=> $1::vector LIMIT $2) t ORDER BY score DESC`,
      params,
    );
    await client.query("COMMIT");
    return res.rows.map((r, i) => ({ ...toHit(r), vectorScore: Number(r.score), vectorRank: i + 1 }));
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export async function lexicalSearch(queryText: string, filters: SearchFilters | undefined, limit: number): Promise<RawHit[]> {
  const en = buildOrTsQuery(queryText);
  const simple = buildSimpleTsQuery(queryText);
  const run = async (config: "english" | "simple", ts: string) => {
    const params: unknown[] = [ts, limit];
    const f = filterSql(filters, params);
    // The fts_config predicate keeps each branch on the GIN index with the matching language configuration.
    const res = await pool().query<Row>(
      `SELECT ${COLUMNS}, ts_rank_cd(c.tsv, q, 32) AS score
       FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id ${DUP_JOIN}, to_tsquery('${config}', $1) q
       WHERE c.fts_config = '${config}'::regconfig AND c.tsv @@ q${f} ORDER BY score DESC LIMIT $2`,
      params,
    );
    return res.rows;
  };
  const [a, b] = await Promise.all([en ? run("english", en) : Promise.resolve([] as Row[]), simple ? run("simple", simple) : Promise.resolve([] as Row[])]);
  // Rank scores from two configurations are comparable enough for a merge (same ts_rank_cd normalisation).
  return [...a, ...b].sort((x, y) => Number(y.score) - Number(x.score)).slice(0, limit).map((r, i) => ({ ...toHit(r), lexicalScore: Number(r.score), lexicalRank: i + 1 }));
}

/** Reciprocal-rank fusion of vector + lexical result lists, normalised to 0..1 over the signals that were available. */
export function fuse(vector: RawHit[], lexical: RawHit[]): RawHit[] {
  const byId = new Map<string, RawHit>();
  for (const h of vector) byId.set(h.chunkId, { ...h });
  for (const h of lexical) {
    const cur = byId.get(h.chunkId);
    if (cur) {
      cur.lexicalScore = h.lexicalScore;
      cur.lexicalRank = h.lexicalRank;
    } else byId.set(h.chunkId, { ...h });
  }
  const { k, wVector, wLexical } = fusionConfig;
  const wv = vector.length ? wVector : 0;
  const wl = lexical.length ? wLexical : 0;
  const max = (wv + wl) / (k + 1) || 1;
  const hits = [...byId.values()];
  for (const h of hits) {
    const s = (h.vectorRank ? wv / (k + h.vectorRank) : 0) + (h.lexicalRank ? wl / (k + h.lexicalRank) : 0);
    h.fusedScore = Math.min(1, s / max);
  }
  return hits.sort((a, b) => b.fusedScore - a.fusedScore);
}

export interface HybridSearchInput {
  query: string;
  /** Precomputed query embedding (avoids a second API call when the caller batches embeddings). */
  embedding?: number[] | null;
  filters?: SearchFilters;
  limit?: number;
  mode?: SearchMode;
}
export interface HybridSearchResult {
  hits: RawHit[];
  degraded: string[];
  latencyMs: { embed: number; vector: number; lexical: number };
}

/** Low-level hybrid search (vector + full-text, fused). Never throws because of embedding failures: falls back to lexical. */
export async function hybridSearch(input: HybridSearchInput): Promise<HybridSearchResult> {
  const mode = input.mode ?? "hybrid";
  const limit = input.limit ?? 40;
  const degraded: string[] = [];
  const latencyMs = { embed: 0, vector: 0, lexical: 0 };
  let embedding = input.embedding ?? null;
  if (mode !== "lexical" && !embedding) {
    const t = performance.now();
    try {
      embedding = await embedQuery(input.query);
    } catch (e) {
      degraded.push("embeddings");
      logger().warn({ err: (e as Error).message }, "query embedding failed; lexical-only retrieval");
    }
    latencyMs.embed = Math.round(performance.now() - t);
  }
  const t1 = performance.now();
  const [vector, lexical] = await Promise.all([
    mode !== "lexical" && embedding ? vectorSearch(embedding, input.filters, limit).catch((e) => (degraded.push("vector"), logger().warn({ err: (e as Error).message }, "vector search failed"), [] as RawHit[])) : Promise.resolve([] as RawHit[]),
    mode !== "vector" ? lexicalSearch(input.query, input.filters, limit).catch((e) => (degraded.push("lexical"), logger().warn({ err: (e as Error).message }, "lexical search failed"), [] as RawHit[])) : Promise.resolve([] as RawHit[]),
  ]);
  latencyMs.vector = latencyMs.lexical = Math.round(performance.now() - t1);
  return { hits: fuse(vector, lexical).slice(0, limit), degraded, latencyMs };
}

/** Neighbour chunks (±radius) of the given hits — candidate expansion. */
export async function neighbours(hits: RawHit[], radius = 1): Promise<RawHit[]> {
  if (!hits.length) return [];
  const docs = hits.map((h) => h.documentId);
  const idx = hits.map((h) => h.chunkIndex);
  const res = await pool().query<Row & { from_chunk: string }>(
    `SELECT ${COLUMNS}, src.cid AS from_chunk FROM unnest($1::uuid[], $2::int[], $3::uuid[]) AS src(did, ci, cid)
     JOIN knowledge_chunks c ON c.document_id = src.did AND c.chunk_index BETWEEN src.ci - $4 AND src.ci + $4 AND c.chunk_index <> src.ci
     JOIN knowledge_sources s ON s.id = c.source_id AND ${ACTIVE} ${DUP_JOIN}`,
    [docs, idx, hits.map((h) => h.chunkId), radius],
  );
  return res.rows.map((r) => ({ ...toHit(r), expandedFrom: r.from_chunk }));
}
