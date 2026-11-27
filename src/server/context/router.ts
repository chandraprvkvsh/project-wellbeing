import { CONTEXT_DOMAINS, type ContextDomain, type ContextRoute, type QueryAnalysis } from "@/shared/types";

/**
 * ContextRouter — deterministic keyword/phrase scoring. No LLM call, so it is free and predictable.
 * Design goal: generic or unrelated questions route to ZERO domains, so no private
 * context is injected unnecessarily. A domain needs topical evidence; first-person framing adds weight.
 */
const KEYWORDS: Record<ContextDomain, string[]> = {
  identity: ["who am i", "about me", "myself", "my life", "my background", "my story", "what do you know about me", "my identity", "where i live", "my age"],
  personality: ["personality", "my character", "temperament", "introvert", "extrovert", "my strengths", "blind spot", "blind spots", "how do i come across", "my tendencies", "my style", "patterns do you notice", "about me", "decision-making style", "decision making style", "my traits", "communication style"],
  career: ["career", "job", "jobs", "work", "boss", "manager", "promotion", "salary", "resume", "interview", "quit", "resign", "employer", "profession", "industry", "coworker", "colleague", "workplace", "career change", "changing careers", "burnout"],
  business: ["startup", "business", "company", "founder", "cofounder", "co-founder", "entrepreneur", "customers", "revenue", "runway", "investor", "fundraise", "fundraising", "side project", "venture", "product launch", "my product"],
  health: ["health", "sick", "illness", "symptom", "symptoms", "doctor", "medical", "pain", "sleep", "insomnia", "diet", "anxiety", "depression", "stress", "medication", "therapy", "mental health", "diagnosis", "energy levels"],
  fitness: ["fitness", "workout", "exercise", "gym", "running", "lifting", "weight", "training", "marathon", "muscle", "cardio", "body fat", "yoga"],
  finance: ["money", "finance", "finances", "financial", "invest", "investing", "investment", "savings", "save", "debt", "mortgage", "budget", "income", "retirement", "wealth", "afford", "rent", "loan", "expenses", "salary", "runway", "tax", "taxes"],
  relationships: ["relationship", "relationships", "partner", "girlfriend", "boyfriend", "wife", "husband", "spouse", "marriage", "married", "dating", "breakup", "friend", "friends", "argument", "fight with", "conflict with", "divorce", "lonely", "loneliness", "intimacy", "trust"],
  family: ["family", "mother", "father", "mom", "dad", "parents", "sister", "brother", "child", "children", "kids", "daughter", "son", "grandparents", "in-laws"],
  goals: ["goal", "goals", "focus on", "priorities", "priority", "objective", "objectives", "plan for", "this week", "this month", "this year", "next year", "milestone", "ambition", "what should i focus", "neglected"],
  habits: ["habit", "habits", "routine", "routines", "discipline", "disciplined", "consistency", "procrastinate", "procrastination", "morning routine", "streak", "willpower", "self-control"],
  productivity: ["productivity", "productive", "time management", "deep work", "focus", "distraction", "distracted", "workflow", "to-do", "todo", "calendar", "schedule", "deadline", "overwhelmed", "prioritize", "prioritise", "organize", "organise", "my day", "get more done", "daily schedule", "manage my time", "my mornings", "work faster", "structure my day", "plan my day", "time blocking", "to do list"],
  philosophy: ["philosophy", "philosophical", "stoic", "stoicism", "meaning of life", "meaningful", "ethics", "moral", "existential", "nihilism", "free will", "virtue", "good life", "purpose", "absurd"],
  spirituality: ["spiritual", "spirituality", "religion", "religious", "god", "faith", "prayer", "meditation", "soul", "buddhism", "mindfulness", "afterlife", "sacred"],
  learning: ["learn", "learning", "study", "studying", "course", "degree", "skill", "skills", "read", "books", "reading", "education", "school", "university", "curriculum", "upskill"],
};

const FIRST_PERSON = /\b(i|i'm|i’m|i've|i’ve|i'd|i’d|i'll|my|me|myself|mine)\b/i;
/** Questions that are about the user as a whole rather than about a topic. */
const SELF_QUERY = [
  /what (?:do you|should you) know about me/i,
  /based on (?:my|what you know)/i,
  /patterns? (?:do you notice|have you noticed)/i,
  /what (?:should|do) i (?:focus|prioriti[sz]e|work on|be thinking)/i,
  /how have i changed/i,
  /my (?:current )?(?:goals|priorities|challenges|decision)/i,
  /what (?:are|were) my/i,
  /about me\b/i,
];

const THRESHOLD = 1.5;

function countMatches(q: string, kw: string): number {
  const esc = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // whole-word / whole-phrase match (prefix allowed for stems like "procrastinat")
  const re = new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`, "i");
  return re.test(q) ? 1 : 0;
}

export function scoreDomains(query: string): { scores: Record<ContextDomain, number>; personal: boolean; selfQuery: boolean } {
  const q = query.toLowerCase();
  const personal = FIRST_PERSON.test(q);
  const selfQuery = SELF_QUERY.some((r) => r.test(q));
  const scores = {} as Record<ContextDomain, number>;
  for (const d of CONTEXT_DOMAINS) {
    let s = 0;
    for (const kw of KEYWORDS[d]) s += countMatches(q, kw) * (kw.includes(" ") ? 1.5 : 1);
    scores[d] = s;
  }
  return { scores, personal, selfQuery };
}

export function routeContextSync(query: string, opts: { analysis?: QueryAnalysis; recentText?: string } = {}): ContextRoute {
  const { scores, personal, selfQuery } = scoreDomains(query);
  const bonus = personal ? 1 : 0;
  const ranked = CONTEXT_DOMAINS.map((d) => ({ d, raw: scores[d], score: scores[d] > 0 ? scores[d] + bonus : 0 })).filter((x) => x.raw > 0).sort((a, b) => b.score - a.score);
  let picked = ranked.filter((x) => x.score >= THRESHOLD).slice(0, 3);
  let reason = "";

  if (picked.length === 0 && selfQuery) {
    const d: ContextDomain[] = /focus|priorit|week|goal/i.test(query) ? ["goals", "productivity", "identity"] : /pattern|decision|personality|about me|changed/i.test(query) ? ["personality", "identity", "goals"] : ["identity", "goals"];
    return { domains: d, confidence: 0.5, reason: "The question is about you as a person rather than one topic, so your core profile and goals are relevant." };
  }

  let domains: ContextDomain[] = picked.map((p) => p.d);
  let confidence = picked.length ? Math.min(0.95, 0.35 + 0.18 * picked[0].score) : 0.05;
  if (picked.length) {
    reason = `Matched ${picked.map((p) => p.d).join(", ")} from the wording${personal ? " and first-person framing" : ""}.`;
  } else if (ranked.length) {
    reason = `Only weak topical signals (${ranked.map((r) => r.d).join(", ")}) and no personal framing — treated as a general question.`;
  } else {
    reason = "No personal or life-domain signals — treated as a general question; no private context needed.";
  }

  const a = opts.analysis;
  if (a) {
    if (!a.usePersonalContext && picked.length === 0) {
      return { domains: [], confidence: Math.max(0.05, 1 - a.domainConfidence) * 0.2, reason: `Query analysis found no need for personal context. ${reason}` };
    }
    if (a.usePersonalContext && a.domains.length) {
      const merged = [...new Set([...a.domains, ...domains])].slice(0, 4);
      domains = merged;
      confidence = Math.max(confidence, a.domainConfidence);
      reason = `${a.domainReason || "Query analysis selected these domains."} ${reason}`.trim();
    }
  }
  return { domains, confidence: Math.round(confidence * 100) / 100, reason };
}

/** The ContextRouter (async signature for future extension; currently deterministic and free). */
export async function routeContext(query: string, opts: { analysis?: QueryAnalysis; recentText?: string } = {}): Promise<ContextRoute> {
  return routeContextSync(query, opts);
}
