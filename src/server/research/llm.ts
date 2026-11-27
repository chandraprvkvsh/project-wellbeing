import { abortable } from '@/server/util/abort';
import { z } from "zod";
import type { AIProvider } from "@/server/ai/provider";
import { resolveUtilityModel } from "@/server/ai/config";
import { env } from "@/server/config";
import { loadPrompt, renderTemplate } from "@/server/prompts";
import { scrubQuery } from "@/server/research/anonymize";
import { coerceIsoDate } from "@/server/research/quality";
import type { RawClaim } from "@/server/research/claims";
import { ANGLE_LABEL, buildSourceTable, type SearchOutcome, type SourceRegistry } from "@/server/research/aggregate";
import type { AngleKind, Claim, Conflict, ResearchInput, SearchAngle, TimeSensitivity } from "@/server/research/types";

const today = (d: Date) => d.toISOString().slice(0, 10);

// ---------------------------------------------------------------- PLAN
const PlanSchema = z.object({
  queries: z.array(z.object({ query: z.string(), angle: z.enum(["primary", "recent", "expert", "counter", "general"]) })),
});

export interface Plan {
  angles: SearchAngle[];
  scrubbed: string[];
}

/** One utility call → 1..N diverse, anonymised queries. Falls back to the scrubbed question on any failure. */
export async function planQueries(ai: AIProvider, input: ResearchInput, opts: { asOf: Date; maxQueries: number; signal?: AbortSignal }): Promise<Plan> {
  const scrubbed: string[] = [];
  const fallback = (): Plan => {
    const s = scrubQuery(input.focus ? `${input.question} ${input.focus}` : input.question);
    if (s.removed.length) scrubbed.push(...s.removed);
    return { angles: [{ query: s.query || "latest news", angle: "general" }], scrubbed };
  };
  try {
    const system = renderTemplate(await loadPrompt("research-plan"), { today: today(opts.asOf), max_queries: opts.maxQueries });
    const util = resolveUtilityModel();
    const stageSignal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
    const { data } = await abortable(ai.generateJSON({
      ...util,
      instructions: system,
      input: `Research question: ${input.question}${input.focus ? `\nFocus: ${input.focus}` : ""}\nDepth: ${input.depth}`,
      schema: PlanSchema,
      schemaName: "research_plan",
      signal: stageSignal,
      maxOutputTokens: 800,
      purpose: "research_plan",
    }), stageSignal);
    const seen = new Set<string>();
    const angles: SearchAngle[] = [];
    for (const q of data.queries) {
      const s = scrubQuery(q.query);
      if (s.removed.length) scrubbed.push(...s.removed);
      const key = s.query.toLowerCase();
      if (!s.query || s.query.length < 3 || seen.has(key)) continue;
      seen.add(key);
      angles.push({ query: s.query, angle: q.angle as AngleKind });
      if (angles.length >= opts.maxQueries) break;
    }
    return angles.length ? { angles, scrubbed } : fallback();
  } catch {
    return fallback();
  }
}

// ---------------------------------------------------------------- EXTRACT
const ExtractSchema = z.object({
  claims: z.array(z.object({ text: z.string(), sources: z.array(z.number().int()), time_sensitivity: z.enum(["stable", "dated", "volatile"]), as_of: z.string().nullable() })),
});

export async function extractClaims(
  ai: AIProvider,
  input: ResearchInput,
  outcomes: SearchOutcome[],
  annotated: Map<SearchOutcome, string>,
  registry: SourceRegistry,
  opts: { asOf: Date; maxClaims: number; signal?: AbortSignal; fromFollowUp?: boolean },
): Promise<RawClaim[]> {
  const used = new Set<number>();
  const blocks = outcomes
    .filter((o) => o.ok && annotated.get(o))
    .map((o) => {
      const text = annotated.get(o)!;
      for (const m of text.matchAll(/\[S(\d+)\]/g)) used.add(Number(m[1]));
      return `### Search (${ANGLE_LABEL[o.angle.angle]}): ${o.angle.query}\n${text}`;
    });
  if (!blocks.length) return [];
  const system = renderTemplate(await loadPrompt("research-extract"), { today: today(opts.asOf), max_claims: opts.maxClaims });
  const util = resolveUtilityModel();
  const { data } = await ai.generateJSON({
    ...util,
    reasoningEffort: "low", // extraction is transcription-like; depth is spent in the reflection pass
    instructions: system,
    input: `Research question: ${input.question}${input.focus ? `\nFocus: ${input.focus}` : ""}\n\nSOURCES\n${buildSourceTable(registry, used)}\n\nFINDINGS\n${blocks.join("\n\n")}`,
    schema: ExtractSchema,
    schemaName: "research_claims",
    signal: opts.signal,
    maxOutputTokens: 3000,
    purpose: "research_extract",
  });
  const out: RawClaim[] = [];
  for (const c of data.claims) {
    const ids = [...new Set(c.sources)].filter(n => used.has(n)).map((n) => registry.byNumber(n)?.id).filter((x): x is string => !!x);
    if (!c.text.trim() || !ids.length) continue; // unsupported claims are dropped, never presented
    out.push({ text: c.text, sourceIds: ids, timeSensitivity: c.time_sensitivity as TimeSensitivity, asOf: coerceIsoDate(c.as_of), fromFollowUp: opts.fromFollowUp });
  }
  return out.slice(0, opts.maxClaims);
}

// ---------------------------------------------------------------- REFLECT
const ReflectSchema = z.object({
  verdict: z.enum(["sufficient", "needs_followup"]),
  conflicts: z.array(z.object({ topic: z.string(), positions: z.array(z.object({ stance: z.string(), claim_ids: z.array(z.number().int()) })), assessment: z.string() })),
  weak_points: z.array(z.string()),
  uncertainties: z.array(z.string()),
  gaps: z.array(z.object({ query: z.string(), reason: z.string() })),
});

export interface Reflection {
  verdict: "sufficient" | "needs_followup";
  conflicts: Conflict[];
  weakPoints: string[];
  uncertainties: string[];
  gaps: Array<{ query: string; reason: string }>;
}

/** The "rethink" step: one HIGH-effort critique of the claim set. */
export async function reflectOnClaims(ai: AIProvider, input: ResearchInput, claims: Claim[], registry: SourceRegistry, opts: { asOf: Date; maxGaps: number; signal?: AbortSignal }): Promise<Reflection> {
  const numbered = claims.map((c, i) => {
    const srcs = c.sourceIds.map((id) => registry.get(id)).filter(Boolean);
    return `C${i + 1}: ${c.text}\n   confidence=${c.confidence}, ${c.timeSensitivity}${c.stale ? " (stale/undated)" : ""}, ${c.agreement} domain(s): ${srcs.map((s) => `${s!.domain} [${s!.tier}${s!.publishedAt ? `, ${s!.publishedAt}` : ""}]`).join("; ")}`;
  });
  const util = resolveUtilityModel();
  const { data } = await ai.generateJSON({
    ...util,
    reasoningEffort: env().RESEARCH_REFLECT_EFFORT,
    instructions: renderTemplate(await loadPrompt("research-reflect"), { today: today(opts.asOf), max_gaps: opts.maxGaps }),
    input: `Research question: ${input.question}${input.focus ? `\nFocus: ${input.focus}` : ""}\n\nCLAIMS\n${numbered.join("\n")}`,
    schema: ReflectSchema,
    schemaName: "research_reflection",
    signal: opts.signal,
    maxOutputTokens: 2000,
    purpose: "research_reflect",
  });
  const claimAt = (n: number) => claims[n - 1];
  const conflicts: Conflict[] = data.conflicts
    .map((c) => ({
      topic: c.topic,
      assessment: c.assessment,
      positions: c.positions
        .map((p) => {
          const cs = p.claim_ids.map(claimAt).filter((x): x is Claim => !!x);
          return { stance: p.stance, claimIds: cs.map((x) => x.id), sourceIds: [...new Set(cs.flatMap((x) => x.sourceIds))] };
        })
        .filter((p) => p.claimIds.length),
    }))
    .filter((c) => c.positions.length >= 2);
  return { verdict: data.verdict, conflicts, weakPoints: data.weak_points.slice(0, 6), uncertainties: data.uncertainties.slice(0, 6), gaps: data.gaps.slice(0, opts.maxGaps) };
}
