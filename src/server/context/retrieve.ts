import { embeddingsEnabled } from "@/server/ai/config";
import { env } from "@/server/config";
import { CONTEXT_DOC_TITLES, DOMAIN_DOCS, type ContextDocSlug, type ContextRoute, type EvidenceItem } from "@/shared/types";
import { embedQuery } from "@/server/ai";
import { queryRows, toVectorLiteral } from "@/server/db";
import { logger } from "@/server/log";
import { noteDegraded } from "@/server/util/degrade";
import { orTsQuery } from "@/server/util/fts";
import { ensureContextDocs } from "@/server/context/docs";

interface SectionHit {
  id: string;
  slug: ContextDocSlug;
  heading: string | null;
  content: string;
  position: number;
  updated_at: Date;
  vec: number | null;
  lex: number | null;
}

/**
 * Section-level hybrid retrieval over the user's life-context docs, restricted to the routed domains.
 * With no routed domains only the advice-style (`preferences`) section is returned — never private facts.
 */
export async function retrieveLifeContext(input: { query: string; route: ContextRoute; limit?: number }): Promise<EvidenceItem[]> {
  await ensureContextDocs();
  const limit = Math.min(input.limit ?? env().LIFE_CONTEXT_MAX_SECTIONS, env().LIFE_CONTEXT_MAX_SECTIONS);
  const priority: ContextDocSlug[] = [];
  for (const d of input.route.domains) for (const s of DOMAIN_DOCS[d]) if (!priority.includes(s)) priority.push(s);
  const docs: ContextDocSlug[] = priority.filter((d) => d !== "preferences");
  const prefOnly = docs.length === 0;
  const prefItem = await preferencesEvidence();
  if (prefOnly) return prefItem ? [prefItem] : [];

  let vecHits: Map<string, number> = new Map();
  {
    if (embeddingsEnabled()) try {
      const v = await embedQuery(input.query);
      const rows = await queryRows<{ id: string; sim: number }>(
        `SELECT s.id, 1 - (e.embedding <=> $1::vector) AS sim FROM context_sections s
         JOIN embeddings e ON e.owner_type = 'context_document' AND e.owner_id = s.id
         WHERE s.slug = ANY($2::text[]) ORDER BY e.embedding <=> $1::vector LIMIT 40`,
        [toVectorLiteral(v), docs],
      );
      vecHits = new Map(rows.map((r) => [r.id, Number(r.sim)]));
    } catch (e) {
      logger().warn({ err: (e as Error).message }, "life-context vector search failed; using lexical + priority only");
    noteDegraded("embeddings");
    }
  }
  const tsq = orTsQuery(input.query);
  const sections = await queryRows<SectionHit>(
    `SELECT s.id, s.slug, s.heading, s.content, s.position, d.updated_at, NULL::float AS vec,
       CASE WHEN $2::text IS NULL THEN 0 ELSE ts_rank_cd(s.tsv, to_tsquery('english', $2)) END AS lex
     FROM context_sections s JOIN life_context_documents d ON d.id = s.document_id
     WHERE s.slug = ANY($1::text[])`,
    [docs, tsq],
  );
  if (!sections.length) return prefItem ? [prefItem] : [];

  const maxLex = Math.max(0.0001, ...sections.map((s) => Number(s.lex ?? 0)));
  const scored = sections.map((s) => {
    const vec = vecHits.get(s.id) ?? null;
    const lexN = Number(s.lex ?? 0) / maxLex;
    const docRank = docs.indexOf(s.slug);
    const prio = 1 - (docRank / Math.max(docs.length, 1)) * 0.6;
    const vecN = vec === null ? 0 : Math.max(0, Math.min(1, (vec - 0.15) / 0.5));
    const relevance = 0.5 * vecN + 0.25 * lexN + 0.25 * prio;
    return { s, vec, lexN, relevance, prio };
  });
  scored.sort((a, b) => b.relevance - a.relevance);

  const out: EvidenceItem[] = [];
  let chars = 0;
  for (const x of scored) {
    if (out.length >= limit || chars >= env().LIFE_CONTEXT_MAX_CHARS) break;
    const body = x.s.content.slice(0, env().LIFE_CONTEXT_MAX_CHARS - chars);
    chars += body.length;
    const title = CONTEXT_DOC_TITLES[x.s.slug];
    out.push({
      id: x.s.id,
      label: "",
      type: "PERSONAL_CONTEXT",
      source: { title: x.s.heading ? `${title} — ${x.s.heading}` : title, domain: x.s.slug, contextSlug: x.s.slug, visibility: "USER_PRIVATE" },
      content: body,
      relevance: Math.round(x.relevance * 1000) / 1000,
      authority: 1,
      recency: Math.max(0, 1 - (Date.now() - x.s.updated_at.getTime()) / (365 * 864e5)),
      personalRelevance: 1,
      confidence: 0.85,
      scores: { vector: x.vec ?? undefined, lexical: x.lexN, fused: x.relevance, final: x.relevance },
    });
  }
  if (prefItem) out.push(prefItem);
  return out;
}

/** The user's advice-style preferences as one compact item (always included when non-empty). */
async function preferencesEvidence(): Promise<EvidenceItem | null> {
  const rows = await queryRows<{ id: string; content: string; updated_at: Date }>(
    `SELECT s.id, s.content, d.updated_at FROM context_sections s JOIN life_context_documents d ON d.id = s.document_id
     WHERE s.slug = 'preferences' ORDER BY s.position`,
  );
  if (!rows.length) return null;
  const body = rows.map((r) => r.content).join("\n\n").slice(0, 900);
  return {
    id: rows[0].id,
    label: "",
    type: "PERSONAL_CONTEXT",
    source: { title: `${CONTEXT_DOC_TITLES.preferences} — advice style`, domain: "preferences", contextSlug: "preferences", visibility: "USER_PRIVATE" },
    content: body,
    relevance: 0.6,
    authority: 1,
    recency: 1,
    personalRelevance: 1,
    confidence: 0.95,
    scores: { final: 0.6 },
  };
}
