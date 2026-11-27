import { embeddingsEnabled } from "@/server/ai/config";
import type { ContextDomain, EvidenceItem } from "@/shared/types";
import { LOCAL_USER_ID } from "@/server/config";
import { embedQuery } from "@/server/ai";
import { queryRows, toVectorLiteral } from "@/server/db";
import { logger } from "@/server/log";
import { noteDegraded } from "@/server/util/degrade";
import { orTsQuery } from "@/server/util/fts";
import { SLUG_TO_DOMAIN } from "@/server/context/domains";
import type { ContextDocSlug } from "@/shared/types";

interface Row {
  id: string;
  type: "episodic" | "semantic";
  kind: string;
  domain: string | null;
  content: string;
  confidence: number;
  importance: number;
  source_conversation_id: string | null;
  last_observed_at: Date;
  occurred_at: Date | null;
  created_at: Date;
  vec: number | null;
  lex: number | null;
}

const MIN_VECTOR_SIM = 0.3;

function domainMatches(memDomain: string | null, wanted: Set<string>): boolean {
  if (!memDomain) return false;
  if (wanted.has(memDomain)) return true;
  const mapped = SLUG_TO_DOMAIN[memDomain as ContextDocSlug];
  return !!mapped && wanted.has(mapped);
}

/** Hybrid (vector + lexical) retrieval over ACTIVE, non-expired memories with importance/recency/confidence weighting. */
export async function retrieveMemories(input: { query: string; domains?: ContextDomain[]; limit?: number; includeEpisodic?: boolean }): Promise<EvidenceItem[]> {
  const limit = input.limit ?? 6;
  const wanted = new Set<string>(input.domains ?? []);
  const typeFilter = input.includeEpisodic === false ? "AND m.type = 'semantic'" : "";
  const base = `m.user_id = $1 AND m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > now()) ${typeFilter}`;
  const cols = "m.id, m.type, m.kind, m.domain, m.content, m.confidence, m.importance, m.source_conversation_id, m.last_observed_at, m.occurred_at, m.created_at";

  const vec = new Map<string, number>();
  if (embeddingsEnabled()) try {
    const v = await embedQuery(input.query);
    const rows = await queryRows<{ id: string; sim: number }>(
      `SELECT m.id, 1 - (e.embedding <=> $2::vector) AS sim FROM memories m
       JOIN embeddings e ON e.owner_type = 'memory' AND e.owner_id = m.id
       WHERE ${base} ORDER BY e.embedding <=> $2::vector LIMIT 30`,
      [LOCAL_USER_ID, toVectorLiteral(v)],
    );
    for (const r of rows) vec.set(r.id, Number(r.sim));
  } catch (e) {
    logger().warn({ err: (e as Error).message }, "memory vector search failed; lexical only");
    noteDegraded("embeddings");
  }
  const tsq = orTsQuery(input.query);
  const lexRows = tsq
    ? await queryRows<{ id: string; lex: number }>(
        `SELECT m.id, ts_rank_cd(m.tsv, to_tsquery('english', $2)) AS lex FROM memories m WHERE ${base} AND m.tsv @@ to_tsquery('english', $2) ORDER BY lex DESC LIMIT 30`,
        [LOCAL_USER_ID, tsq],
      )
    : [];
  const lex = new Map(lexRows.map((r) => [r.id, Number(r.lex)]));
  const ids = [...new Set([...vec.keys(), ...lex.keys()])];
  if (!ids.length) return [];
  const rows = await queryRows<Row>(`SELECT ${cols}, NULL::float AS vec, NULL::float AS lex FROM memories m WHERE m.id = ANY($1::uuid[])`, [ids]);
  const maxLex = Math.max(0.0001, ...lex.values());

  const scored = rows
    .map((r) => {
      const v = vec.get(r.id) ?? null;
      const l = lex.get(r.id) ?? 0;
      const vecN = v === null ? 0 : Math.max(0, Math.min(1, (v - 0.15) / 0.5));
      const lexN = l / maxLex;
      if ((v ?? 0) < MIN_VECTOR_SIM && l <= 0) return null;
      const relevance = Math.max(vecN, 0) * 0.65 + lexN * 0.35;
      const ageDays = (Date.now() - (r.occurred_at ?? r.last_observed_at).getTime()) / 864e5;
      const recency = Math.exp(-ageDays / (r.type === "episodic" ? 45 : 365));
      let final = relevance * 0.6 + r.importance * 0.15 + recency * 0.1 + r.confidence * 0.15;
      if (wanted.size && r.domain) final += domainMatches(r.domain, wanted) ? 0.08 : -0.05;
      return { r, v, lexN, relevance, recency, final };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => b.final - a.final)
    .slice(0, limit);

  return scored.map((x) => ({
    id: x.r.id,
    label: "",
    type: "MEMORY" as const,
    source: { title: x.r.type === "episodic" ? "Memory (event)" : "Memory", domain: x.r.domain, memoryId: x.r.id, conversationId: x.r.source_conversation_id ?? undefined, visibility: "USER_PRIVATE" as const },
    content: x.r.content,
    relevance: Math.round(x.relevance * 1000) / 1000,
    authority: 1,
    recency: Math.round(x.recency * 1000) / 1000,
    personalRelevance: 1,
    confidence: x.r.confidence,
    scores: { vector: x.v ?? undefined, lexical: x.lexN, final: Math.round(x.final * 1000) / 1000 },
  }));
}
