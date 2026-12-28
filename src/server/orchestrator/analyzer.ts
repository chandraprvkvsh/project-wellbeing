import { z } from "zod";
import { CONTEXT_DOMAINS, type ContextDomain, type Intent, type QueryAnalysis, type SubQuery } from "@/shared/types";
import type { AIProvider, InputMessage } from "@/server/ai/provider";
import { resolveUtilityModel } from "@/server/ai/config";
import { logger } from "@/server/log";
import { loadPrompt } from "@/server/prompts";
import { urgentSensitivities } from "./urgent";

const INTENTS = ["decision", "advice", "factual", "emotional_support", "planning", "reflection", "learning", "personal_recall", "smalltalk", "context_update", "other"] as const;
const TARGETS = ["personal_context", "memory", "conversation", "knowledge", "web"] as const;
const SENS = ["health", "finance", "mental_health", "relationships", "legal"] as const;

/** Shape of the single utility-model call (strict structured output: no optionals, no defaults). */
export const AnalysisSchema = z.object({
  intent: z.enum(INTENTS),
  domains: z.array(z.enum(CONTEXT_DOMAINS)),
  domainConfidence: z.number(),
  domainReason: z.string(),
  subqueries: z.array(z.object({ question: z.string(), targets: z.array(z.enum(TARGETS)) })),
  usePersonalContext: z.boolean(),
  useKnowledge: z.boolean(),
  useWeb: z.boolean(),
  webReason: z.string(),
  timeSensitive: z.boolean(),
  sensitivities: z.array(z.enum(SENS)),
  correctionLikely: z.boolean(),
});

/**
 * What a quick (voice) request asks the model: the same judgements of intent, life areas and sensitivities, without the
 * parts quick mode does not use (sub-questions, web and library routing, written reasons). Those were most of the output,
 * and the output is most of the wait.
 */
export const QuickAnalysisSchema = AnalysisSchema.pick({ intent: true, domains: true, sensitivities: true, usePersonalContext: true, correctionLikely: true });

const SMALLTALK = /^(hi|hello|hey|yo|thanks|thank you|thx|ok|okay|cool|great|nice|good (morning|evening|night|afternoon)|bye|goodbye|got it|sounds good|awesome|perfect|lol)\b[\s!.?,]*$/i;

/** Trivial messages never need retrieval or an analysis LLM call (cost control). */
export function isTrivial(query: string): boolean {
  const q = query.trim();
  return q.length <= 40 && SMALLTALK.test(q);
}

const DOMAIN_KEYWORDS: Record<ContextDomain, RegExp> = {
  identity: /\b(who am i|myself|my identity|about me|my life|my story)\b/i,
  personality: /\b(personality|introvert|extrovert|temperament|my (strengths|weaknesses|blind ?spots)|how i (react|tend|am)|patterns? (about|in) me|decision[- ]making style|my style)\b/i,
  career: /\b(career|job|work|boss|manager|promotion|resign|quit|salary|interview|hire|hiring|profession|employer|coworker|colleague|unemployed)\b/i,
  business: /\b(startup|start-up|company|business|founder|entrepreneur|customers?|revenue|product[- ]market|pitch|investor|fundrais\w*|side project)\b/i,
  health: /\b(health|sick|illness|symptom|pain|doctor|medic\w*|diagnos\w*|sleep|anxiety|depress\w*|therapy|diet|nutrition|injur\w*)\b/i,
  fitness: /\b(fitness|workout|exercise|gym|run(ning)?|lift(ing)?|weight|muscle|cardio|training|marathon|yoga)\b/i,
  finance: /\b(money|finance\w*|invest\w*|stocks?|savings?|debt|loan|mortgage|budget|retire\w*|tax(es)?|income|wealth|runway|afford|crypto|etf)\b/i,
  relationships: /\b(relationship|partner|girlfriend|boyfriend|wife|husband|marriage|married|dating|breakup|friend(s|ship)?|argument|fight|lonely|conflict|attachment)\b/i,
  family: /\b(family|mother|father|mom|dad|parents?|sister|brother|kids?|children|son|daughter|grandparent|in-laws?)\b/i,
  goals: /\b(goals?|objective|ambition|plan for|milestone|resolution|target|priorit(y|ies)|focus (on|this)|what should i focus)\b/i,
  habits: /\b(habits?|routine|streak|consisten(t|cy)|discipline|procrastinat\w*|willpower|morning routine)\b/i,
  productivity: /\b(productiv\w*|focus|time management|deep work|to-?do|task|schedule|burnout|overwhelm\w*|prioriti[sz]e|efficien\w*)\b/i,
  philosophy: /\b(philosoph\w*|stoic\w*|meaning of|meaningful|ethic\w*|virtue|existential\w*|nietzsche|marcus aurelius|seneca|epictetus|absurd\w*|free will)\b/i,
  spirituality: /\b(spiritual\w*|meditat\w*|mindful\w*|faith|god|soul|buddh\w*|prayer|religio\w*|sacred)\b/i,
  learning: /\b(learn\w*|study|course|read(ing)? (list|books?)|skill|curriculum|degree|practice|master(y)?)\b/i,
};

const PERSONAL_SIGNAL = /\b(i|i'm|i am|i've|i'd|my|me|mine|myself)\b/i;
const WEB_SIGNAL = /\b(latest|current(ly)?|today|right now|this (week|month|year)|recent(ly)?|news|what('s| has) changed|up[- ]to[- ]date|20(2[4-9]|3\d)|price of|interest rates?|new research|just (released|announced))\b/i;
const CORRECTION = /\b(no longer|not true anymore|that's (not true|wrong|outdated)|that is (not true|wrong|outdated)|actually,? (i|my)|(?<!\b(?:should|shall|can|could|would|will|do|did|to|if|whether|must|might|may|what if)\s)\bi (changed|switched|moved|quit|left|stopped|broke up)|correction|scratch that|i was wrong about|not anymore|used to)\b/i;
/** The user points at their own uploaded material — those documents live in the knowledge store, so always search it. */
export const USER_DOC_CUE = /\b(?:my|our) (?:[\w'’-]+ ){0,3}?(?:notes?|documents?|docs?|files?|uploads?|journal|diary|pdf|papers?|essays?|writings?)\b|\bthe (?:notes?|documents?|docs?|files?|pdf|paper) (?:i|we) (?:uploaded|attached|wrote|saved)\b|\b(?:i|we) (?:uploaded|attached)\b|\b(?:uploaded|attached) (?:notes?|documents?|files?|pdf)\b/i;
const KNOWLEDGE_SIGNAL = /\b(what does .* say|according to|research|evidence|study|studies|science|theory|framework|book|philosoph\w*|stoic\w*|how (do|does|to|can)|why (do|does)|what makes|habit formation|psycholog\w*)\b/i;
const SENS_PATTERNS: Array<[QueryAnalysis["sensitivities"][number], RegExp]> = [
  ["health", /\b(symptom|pain|doctor|medic\w*|diagnos\w*|injur\w*|illness|disease|dosage|pregnan\w*|blood|surgery|diet|supplement)\b/i],
  // added 27 December: everyday words for the body, so a symptom counts even when the model names no sensitivity
  ["health", /\b(headaches?|migraines?|sleep\w*|slept|asleep|insomnia|dizz\w*|vertigo|faint(ed|ing)?|light[- ]?headed\w*|chest|palpitations?|heart ?(beat|rate|attack)|heart (is |was |keeps )?(racing|pounding)|short(ness)? of breath|breathless\w*|(can't|cannot|can not|can’t|hard to|trouble) breath\w*|nause\w*|vomit\w*|fever\w*|fatigue\w*|exhaust\w*|numb(ness)?|stomach|unwell|aches?|aching|symptoms|supplements)\b/i],
  ["finance", /\b(invest\w*|stocks?|loan|mortgage|debt|retire\w*|tax(es)?|savings?|crypto|portfolio|afford|quit my job|runway|salary|budget)\b/i],
  ["mental_health", /\b(depress\w*|anxi\w*|panic|suicid\w*|self[- ]harm|hopeless|overwhelmed|burnout|trauma|grief|lonely|therapy|can't cope)\b/i],
  ["relationships", /\b(relationship|partner|spouse|marriage|divorce|breakup|dating|girlfriend|boyfriend|friend|argument|toxic|cheat\w*)\b/i],
  ["legal", /\b(lawsuit|legal|lawyer|contract|sue|custody|visa|immigration|court)\b/i],
];

/** Deterministic fallback used when AI is unavailable (and as the baseline for trivial input). */
export function heuristicAnalysis(query: string): QueryAnalysis {
  const q = query.trim();
  if (isTrivial(q)) {
    return {
      query: q, intent: "smalltalk", domains: [], domainConfidence: 1, domainReason: "Greeting or acknowledgement; no retrieval needed.",
      subqueries: [], usePersonalContext: false, useKnowledge: false, useWeb: false, timeSensitive: false, sensitivities: [], correctionLikely: false,
    };
  }
  const scored = (Object.entries(DOMAIN_KEYWORDS) as Array<[ContextDomain, RegExp]>)
    .map(([d, re]) => ({ d, n: (q.match(new RegExp(re.source, "gi")) ?? []).length }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n);
  const domains = scored.slice(0, 3).map((x) => x.d);
  const sensitivities = [...new Set([...SENS_PATTERNS.filter(([, re]) => re.test(q)).map(([s]) => s), ...urgentSensitivities(q)])];
  const personal = PERSONAL_SIGNAL.test(q);
  const useWeb = WEB_SIGNAL.test(q);
  const decision = /\b(should i|whether to|torn between|decide|decision|choose between|or should)\b/i.test(q);
  const correction = CORRECTION.test(q);
  let intent: Intent = "other";
  if (correction) intent = "context_update";
  else if (decision) intent = "decision";
  else if (/\b(feel|feeling|sad|angry|upset|scared|stressed|hurt)\b/i.test(q) && personal) intent = "emotional_support";
  else if (/\bplan|schedule|roadmap|this week|next (month|year)\b/i.test(q)) intent = "planning";
  else if (/\b(what do you know about me|what patterns|my (goals|habits)|remember)\b/i.test(q)) intent = "personal_recall";
  else if (personal) intent = "advice";
  else if (KNOWLEDGE_SIGNAL.test(q)) intent = "learning";
  else if (/^(what|who|when|where|how many|is|are)\b/i.test(q)) intent = "factual";
  return {
    query: q,
    intent,
    domains,
    domainConfidence: domains.length ? Math.min(0.85, 0.45 + 0.15 * (scored[0]?.n ?? 0)) : 0.2,
    domainReason: domains.length ? `Keyword match on: ${domains.join(", ")}.` : "No clear life domain detected.",
    subqueries: decision && domains.length ? domains.slice(0, 3).map((d) => ({ question: `${d} considerations for: ${q}`, targets: ["personal_context", "memory", "knowledge"] as SubQuery["targets"] })) : [],
    usePersonalContext: personal || decision || intent === "personal_recall" || domains.length > 0 && personal,
    useKnowledge: KNOWLEDGE_SIGNAL.test(q) || USER_DOC_CUE.test(q) || decision || intent === "advice" || intent === "learning",
    useWeb,
    webReason: useWeb ? "The question mentions current or recent information." : undefined,
    timeSensitive: useWeb,
    sensitivities,
    correctionLikely: correction,
  };
}

export interface AnalyzeContext {
  ai: () => AIProvider;
  /** Recent turns (resolves follow-ups like "what about the second option?"). */
  recent?: InputMessage[];
  conversationSummary?: string | null;
  signal?: AbortSignal;
  /** Quick mode without web or library search: the short analysis (QuickAnalysisSchema). */
  quick?: boolean;
}

/**
 * Query understanding + decomposition + intent + routing hints in ONE utility-model call.
 * Falls back to deterministic heuristics when the AI is unavailable or the message is trivial.
 */
export async function analyzeQuery(query: string, ctx: AnalyzeContext): Promise<QueryAnalysis> {
  const base = heuristicAnalysis(query);
  if (isTrivial(query)) return base;
  try {
    const system = await loadPrompt(ctx.quick ? "query-analysis-quick" : "query-analysis");
    const recent = (ctx.recent ?? []).slice(-6).map((m) => `${m.role.toUpperCase()}: ${m.content.slice(0, 500)}`).join("\n");
    const input = [
      ctx.conversationSummary ? `Conversation summary so far: ${ctx.conversationSummary.slice(0, 800)}` : "",
      recent ? `Recent messages:\n${recent}` : "",
      `Latest user message:\n${query.slice(0, 4000)}`,
    ].filter(Boolean).join("\n\n");
    const { model, reasoningEffort } = resolveUtilityModel();
    if (ctx.quick) {
      const { data: q } = await ctx.ai().generateJSON({
        model, reasoningEffort, instructions: system, input, schema: QuickAnalysisSchema, schemaName: "query_analysis_quick", purpose: "query_analysis", signal: ctx.signal, maxOutputTokens: 1200,
      });
      // the keyword analysis fills what was not asked; it can only add sensitivities, never remove one the model gave
      return {
        ...base,
        intent: q.intent,
        domains: [...new Set(q.domains)].slice(0, 4),
        domainConfidence: q.domains.length ? 0.8 : base.domainConfidence,
        domainReason: q.domains.length ? "Quick analysis." : base.domainReason,
        usePersonalContext: q.usePersonalContext,
        sensitivities: [...new Set([...q.sensitivities, ...base.sensitivities])],
        correctionLikely: q.correctionLikely || base.correctionLikely,
      };
    }
    const { data } = await ctx.ai().generateJSON({
      model, reasoningEffort, instructions: system, input, schema: AnalysisSchema, schemaName: "query_analysis", purpose: "query_analysis", signal: ctx.signal, maxOutputTokens: 1200,
    });
    const domains = [...new Set(data.domains)].slice(0, 4);
    const sens = [...new Set([...data.sensitivities, ...base.sensitivities])];
    return {
      query,
      intent: data.intent,
      domains,
      domainConfidence: Math.min(1, Math.max(0, data.domainConfidence)),
      domainReason: data.domainReason || base.domainReason,
      subqueries: data.subqueries.filter((s) => s.question.trim()).slice(0, 6).map((s) => ({ question: s.question.trim(), targets: s.targets.length ? s.targets : ["knowledge"] })),
      usePersonalContext: data.usePersonalContext,
      useKnowledge: data.useKnowledge || USER_DOC_CUE.test(query), // safety net: never skip the user's own documents
      useWeb: data.useWeb,
      webReason: data.webReason || undefined,
      timeSensitive: data.timeSensitive,
      // safety nets: never lose a deterministic sensitivity / correction signal
      sensitivities: sens,
      correctionLikely: data.correctionLikely || base.correctionLikely,
    };
  } catch (e) {
    logger().warn({ err: (e as Error).message }, "analyzeQuery fell back to heuristics");
    return base;
  }
}
