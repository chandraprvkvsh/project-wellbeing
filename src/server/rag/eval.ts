import fs from "node:fs";
import { z } from "zod";
import { ai, resolveUtilityModel } from "@/server/ai";
import { queryRows } from "@/server/db";
import type { ContextDomain, EvidenceItem } from "@/shared/types";
import { hybridSearch, type SearchMode } from "@/server/rag/search";
import { retrieveKnowledge } from "@/server/rag/retrieve";

// ------------------------------------------------------------------ dataset
export const EvalQuestionSchema = z.object({
  id: z.string(),
  question: z.string(),
  domains: z.array(z.string()).default([]),
  kind: z.enum(["answerable", "out_of_corpus"]),
  relevantSources: z.array(z.string()),
  keywords: z.array(z.string()).default([]),
});
export const EvalDatasetSchema = z.object({ description: z.string().optional(), questions: z.array(EvalQuestionSchema) });
export type EvalQuestion = z.infer<typeof EvalQuestionSchema>;

export function loadEvalDataset(file: string): EvalQuestion[] {
  return EvalDatasetSchema.parse(JSON.parse(fs.readFileSync(file, "utf8"))).questions;
}

// ------------------------------------------------------------------ metrics (pure)
export interface Ranked {
  /** manifest id of the source the chunk comes from (null for uploads). */
  source: string | null;
  content: string;
  /** LLM-judged relevance 0..1 when the mode reranks. */
  score?: number;
}

/** A chunk is relevant iff it is from a relevant source AND (no keywords given OR it mentions one of them). */
export function isRelevant(q: Pick<EvalQuestion, "relevantSources" | "keywords">, r: Ranked): boolean {
  if (!r.source || !q.relevantSources.includes(r.source)) return false;
  if (!q.keywords.length) return true;
  const text = r.content.toLowerCase();
  return q.keywords.some((k) => text.includes(k.toLowerCase()));
}

/** Source-coverage recall: fraction of the expected sources that have ≥1 relevant passage in the top-k. */
export function recallAtK(q: EvalQuestion, ranked: Ranked[], k: number): number {
  if (!q.relevantSources.length) return 0;
  const covered = new Set(ranked.slice(0, k).filter((r) => isRelevant(q, r)).map((r) => r.source!));
  return covered.size / q.relevantSources.length;
}

/** Fraction of the returned top-k passages that are relevant (denominator = how many were returned, at most k). */
export function precisionAtK(q: EvalQuestion, ranked: Ranked[], k: number): number {
  const top = ranked.slice(0, k);
  return top.length ? top.filter((r) => isRelevant(q, r)).length / top.length : 0;
}

export const hitAtK = (q: EvalQuestion, ranked: Ranked[], k: number): number => (ranked.slice(0, k).some((r) => isRelevant(q, r)) ? 1 : 0);

export function reciprocalRank(q: EvalQuestion, ranked: Ranked[]): number {
  const i = ranked.findIndex((r) => isRelevant(q, r));
  return i >= 0 ? 1 / (i + 1) : 0;
}

/** Binary-relevance nDCG@k; ideal ranking puts min(k, #relevant-in-list... capped by k) relevant items first. */
export function ndcgAtK(q: EvalQuestion, ranked: Ranked[], k: number): number {
  const rel = ranked.slice(0, k).map((r) => (isRelevant(q, r) ? 1 : 0));
  const dcg = rel.reduce((s: number, r, i) => s + r / Math.log2(i + 2), 0);
  const totalRel = ranked.filter((r) => isRelevant(q, r)).length;
  const ideal = Array.from({ length: Math.min(k, totalRel) }, (_, i) => 1 / Math.log2(i + 2)).reduce((a, b) => a + b, 0);
  return ideal ? dcg / ideal : 0;
}

export const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

// ------------------------------------------------------------------ runner
export type EvalMode = "vector" | "lexical" | "hybrid" | "pipeline_no_rerank" | "pipeline";
export const EVAL_MODES: EvalMode[] = ["vector", "lexical", "hybrid", "pipeline_no_rerank", "pipeline"];

export interface ModeMetrics {
  hitAt5: number;
  recallAt8: number;
  precisionAt5: number;
  precisionAt8: number;
  mrr: number;
  ndcgAt8: number;
  avgReturned: number;
}
export interface QuestionResult {
  id: string;
  /** Highest LLM-judged relevance among the evidence the full pipeline returned (0 when it returned nothing). */
  topRelevance: number;
  question: string;
  kind: EvalQuestion["kind"];
  modes: Record<EvalMode, { returned: number; sources: Array<string | null>; relevantReturned: number }>;
  judge?: { contextRelevance: number; grounding: number; citationCorrectness: number; answerPreview: string };
  latencyMs: number;
}
export interface EvalReport {
  generatedAt: string;
  model: { chat: string; embedding: string };
  corpus: { sources: number; chunks: number };
  questions: number;
  answerable: number;
  outOfCorpus: number;
  metrics: Record<EvalMode, ModeMetrics>;
  rerankerLift: { precisionAt5: number; mrr: number; ndcgAt8: number; hitAt5: number };
  /**
   * Calibration of evidence strength: does the pipeline score evidence for answerable questions visibly higher than for
   * questions the corpus only covers tangentially? auc = P(top relevance of a random answerable question > that of a random
   * out-of-corpus question); strong/weak rates use the 0.85 cut-off ("9/10 or better" = strong).
   */
  calibration: { auc: number; answerableStrong: number; outOfCorpusWeak: number; meanTopAnswerable: number; meanTopOutOfCorpus: number; outOfCorpusEmpty: number };
  judge?: { contextRelevance: number; grounding: number; citationCorrectness: number; n: number };
  skippedQuestions: string[];
  perQuestion: QuestionResult[];
}

const K_POOL = 8;

async function manifestIds(): Promise<Map<string, string | null>> {
  const rows = await queryRows<{ id: string; manifest_id: string | null }>("SELECT id, manifest_id FROM knowledge_sources");
  return new Map(rows.map((r) => [r.id, r.manifest_id]));
}

async function rankFor(mode: EvalMode, q: EvalQuestion, ids: Map<string, string | null>): Promise<Ranked[]> {
  const domains = q.domains as ContextDomain[];
  if (mode === "vector" || mode === "lexical" || mode === "hybrid") {
    const { hits } = await hybridSearch({ query: q.question, mode: mode as SearchMode, limit: K_POOL });
    return hits.map((h) => ({ source: ids.get(h.sourceId) ?? null, content: h.content }));
  }
  const r = await retrieveKnowledge({ query: q.question, domains, rerank: mode === "pipeline", limit: K_POOL });
  return r.evidence.map((e) => ({ source: ids.get(e.source.sourceId ?? "") ?? null, content: e.content, score: e.scores?.rerank }));
}

const JudgeSchema = z.object({
  contextRelevance: z.number(),
  grounding: z.number(),
  citations: z.array(z.object({ label: z.string(), supported: z.boolean() })),
});

/** LLM-judged quality of a generated answer: passages relevant? claims grounded? citations point at supporting text? */
async function judgeAnswer(question: string, evidence: EvidenceItem[]): Promise<QuestionResult["judge"] | undefined> {
  if (!evidence.length) return undefined;
  const labelled = evidence.map((e, i) => ({ label: `K${i + 1}`, source: [e.source.title, e.source.chapter].filter(Boolean).join(" › "), text: e.content.slice(0, 900) }));
  const model = resolveUtilityModel();
  const answer = await ai().generateText({
    ...model,
    purpose: "rag.eval.answer",
    instructions: "Answer the question in 120 words or fewer using ONLY the numbered passages. Cite supporting passages inline like [K1]. If the passages do not contain enough to answer, say so plainly.",
    input: JSON.stringify({ question, passages: labelled }),
  });
  const { data } = await ai().generateJSON({
    ...model,
    purpose: "rag.eval.judge",
    instructions:
      "You audit a retrieval-augmented answer. Return: contextRelevance (0-10: how useful the passages are for answering the question), grounding (0-10: share of the answer's factual claims that are directly supported by the passages; 10 = nothing unsupported), and citations: for every [K#] citation in the answer, whether that passage actually supports the claim it is attached to.",
    input: JSON.stringify({ question, passages: labelled, answer: answer.text }),
    schemaName: "rag_judge",
    schema: JudgeSchema,
  });
  const cites = data.citations;
  return {
    contextRelevance: Math.max(0, Math.min(10, data.contextRelevance)) / 10,
    grounding: Math.max(0, Math.min(10, data.grounding)) / 10,
    citationCorrectness: cites.length ? cites.filter((c) => c.supported).length / cites.length : 0,
    answerPreview: answer.text.slice(0, 220),
  };
}

export interface RunOptions {
  judge?: boolean;
  onProgress?: (msg: string) => void;
}

export async function runEvaluation(questions: EvalQuestion[], opts: RunOptions = {}): Promise<EvalReport> {
  const ids = await manifestIds();
  const ingested = new Set(
    (await queryRows<{ manifest_id: string }>("SELECT DISTINCT s.manifest_id FROM knowledge_sources s JOIN knowledge_chunks c ON c.source_id = s.id WHERE s.manifest_id IS NOT NULL")).map((r) => r.manifest_id),
  );
  const skipped: string[] = [];
  const active = questions.filter((q) => {
    if (q.kind === "out_of_corpus") return true;
    const present = q.relevantSources.filter((s) => ingested.has(s));
    if (!present.length) {
      skipped.push(q.id);
      return false;
    }
    q.relevantSources = present; // only score against sources that are actually in the corpus
    return true;
  });

  const perQuestion: QuestionResult[] = [];
  const pools: Record<EvalMode, Array<{ q: EvalQuestion; ranked: Ranked[] }>> = { vector: [], lexical: [], hybrid: [], pipeline_no_rerank: [], pipeline: [] };
  const judged: NonNullable<QuestionResult["judge"]>[] = [];

  for (const q of active) {
    const t0 = performance.now();
    const modes = {} as QuestionResult["modes"];
    let pipelineEvidence: EvidenceItem[] = [];
    for (const mode of EVAL_MODES) {
      const ranked = await rankFor(mode, q, ids);
      pools[mode].push({ q, ranked });
      modes[mode] = { returned: ranked.length, sources: ranked.map((r) => r.source), relevantReturned: ranked.filter((r) => isRelevant(q, r)).length };
    }
    let judge: QuestionResult["judge"];
    if (opts.judge && q.kind === "answerable") {
      pipelineEvidence = (await retrieveKnowledge({ query: q.question, domains: q.domains as ContextDomain[], limit: K_POOL })).evidence;
      try {
        judge = await judgeAnswer(q.question, pipelineEvidence);
        if (judge) judged.push(judge);
      } catch (e) {
        opts.onProgress?.(`  judge failed for ${q.id}: ${(e as Error).message}`);
      }
    }
    const top = Math.max(0, ...pools.pipeline[pools.pipeline.length - 1].ranked.map((r) => r.score ?? 0));
    perQuestion.push({ id: q.id, topRelevance: top, question: q.question, kind: q.kind, modes, judge, latencyMs: Math.round(performance.now() - t0) });
    opts.onProgress?.(`  ${q.id.padEnd(24)} top relevance ${top.toFixed(1)}  ${q.kind === "out_of_corpus" ? `returned ${modes.pipeline.returned} (tangential material)` : `hit@5 ${modes.pipeline.relevantReturned ? "✓" : "✗"}  relevant ${modes.pipeline.relevantReturned}/${modes.pipeline.returned}`}`);
  }

  const answerable = (m: EvalMode) => pools[m].filter((p) => p.q.kind === "answerable");
  const metrics = Object.fromEntries(
    EVAL_MODES.map((m) => {
      const a = answerable(m);
      return [
        m,
        {
          hitAt5: mean(a.map((p) => hitAtK(p.q, p.ranked, 5))),
          recallAt8: mean(a.map((p) => recallAtK(p.q, p.ranked, 8))),
          precisionAt5: mean(a.map((p) => precisionAtK(p.q, p.ranked, 5))),
          precisionAt8: mean(a.map((p) => precisionAtK(p.q, p.ranked, 8))),
          mrr: mean(a.map((p) => reciprocalRank(p.q, p.ranked))),
          ndcgAt8: mean(a.map((p) => ndcgAtK(p.q, p.ranked, 8))),
          avgReturned: mean(a.map((p) => p.ranked.length)),
        } satisfies ModeMetrics,
      ];
    }),
  ) as Record<EvalMode, ModeMetrics>;
  const oos = (m: EvalMode) => pools[m].filter((p) => p.q.kind === "out_of_corpus");
  const tops = (kind: EvalQuestion["kind"]) => perQuestion.filter((p) => p.kind === kind).map((p) => p.topRelevance);
  const ta = tops("answerable");
  const to = tops("out_of_corpus");
  let wins = 0;
  for (const a of ta) for (const o of to) wins += a > o ? 1 : a === o ? 0.5 : 0;
  const calibration = {
    auc: ta.length && to.length ? wins / (ta.length * to.length) : 1,
    answerableStrong: ta.length ? ta.filter((x) => x >= 0.85).length / ta.length : 0,
    outOfCorpusWeak: to.length ? to.filter((x) => x < 0.85).length / to.length : 1,
    meanTopAnswerable: mean(ta),
    meanTopOutOfCorpus: mean(to),
    outOfCorpusEmpty: to.length ? to.filter((x) => x === 0).length / to.length : 1,
  };

  const chunks = await queryRows<{ s: string; c: string }>("SELECT (SELECT count(*) FROM knowledge_sources WHERE ingestion_status = 'ingested') s, (SELECT count(*) FROM knowledge_chunks) c");
  const { aiEnvConfig } = await import("@/server/ai");
  const cfg = aiEnvConfig();
  return {
    generatedAt: new Date().toISOString(),
    model: { chat: cfg.model, embedding: cfg.embeddingModel },
    corpus: { sources: Number(chunks[0].s), chunks: Number(chunks[0].c) },
    questions: active.length,
    answerable: answerable("pipeline").length,
    outOfCorpus: oos("pipeline").length,
    metrics,
    rerankerLift: {
      precisionAt5: metrics.pipeline.precisionAt5 - metrics.pipeline_no_rerank.precisionAt5,
      mrr: metrics.pipeline.mrr - metrics.pipeline_no_rerank.mrr,
      ndcgAt8: metrics.pipeline.ndcgAt8 - metrics.pipeline_no_rerank.ndcgAt8,
      hitAt5: metrics.pipeline.hitAt5 - metrics.pipeline_no_rerank.hitAt5,
    },
    calibration,
    judge: judged.length ? { contextRelevance: mean(judged.map((j) => j.contextRelevance)), grounding: mean(judged.map((j) => j.grounding)), citationCorrectness: mean(judged.map((j) => j.citationCorrectness)), n: judged.length } : undefined,
    skippedQuestions: skipped,
    perQuestion,
  };
}

export interface Thresholds {
  hitAt5: number;
  recallAt8: number;
  precisionAt5: number;
  mrr: number;
  calibrationAuc: number;
}
export const DEFAULT_THRESHOLDS: Thresholds = { hitAt5: 0.85, recallAt8: 0.45, precisionAt5: 0.6, mrr: 0.7, calibrationAuc: 0.8 };

export function checkThresholds(r: EvalReport, t: Thresholds): string[] {
  const p = r.metrics.pipeline;
  const fails: string[] = [];
  if (p.hitAt5 < t.hitAt5) fails.push(`hit@5 ${p.hitAt5.toFixed(2)} < ${t.hitAt5}`);
  if (p.recallAt8 < t.recallAt8) fails.push(`recall@8 ${p.recallAt8.toFixed(2)} < ${t.recallAt8}`);
  if (p.precisionAt5 < t.precisionAt5) fails.push(`precision@5 ${p.precisionAt5.toFixed(2)} < ${t.precisionAt5}`);
  if (p.mrr < t.mrr) fails.push(`MRR ${p.mrr.toFixed(2)} < ${t.mrr}`);
  if (r.outOfCorpus && r.calibration.auc < t.calibrationAuc) fails.push(`evidence-strength AUC ${r.calibration.auc.toFixed(2)} < ${t.calibrationAuc}`);
  return fails;
}
