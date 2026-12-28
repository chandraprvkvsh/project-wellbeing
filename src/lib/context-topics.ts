import { CONTEXT_DOC_SLUGS, CONTEXT_DOC_TITLES, type ContextDocSlug } from "@/shared/types";

/** A gentle, domain-specific nudge ("What would you like me to know about your career?"). */
const NUDGE: Record<ContextDocSlug, string> = {
  "about-me": "who you are, where you’re from, what your days look like",
  personality: "how you tend to think, react under stress, and relate to people",
  values: "what you won’t compromise on and what you want your life to stand for",
  career: "your work, your path so far, and what you want next",
  business: "any company or side project — what it does, how it’s going, what worries you",
  goals: "what you’re trying to achieve this year, and in five years",
  health: "your health, energy, sleep, conditions or concerns worth keeping in mind",
  fitness: "how you move, train and recover — what works and what doesn’t",
  finances: "your money situation, obligations, runway and what you’re building toward",
  relationships: "the people who matter — partners, friends, tensions, what you want from them",
  family: "your family, responsibilities and the dynamics that shape your choices",
  habits: "routines you keep, ones you’re building, and the ones that slip",
  productivity: "how you work best, what derails you, the systems you’ve tried",
  learning: "what you’re studying, how you learn, what you want to master",
  philosophy: "the ideas and principles you live by or wrestle with",
  spirituality: "beliefs, practices, or questions of meaning that matter to you",
  aspirations: "the bigger picture — the life you hope to be living",
  "current-challenges": "what’s hard right now, and what you keep circling back to",
  preferences: "how you like advice delivered — direct or gentle, brief or detailed",
  "decision-principles": "how you make big decisions, and the rules of thumb you trust",
};

export function topicNudge(slug: ContextDocSlug): string {
  return NUDGE[slug];
}
/** "yourself" for About Me, otherwise "your career", "your decision principles"… */
export function topicNoun(slug: ContextDocSlug): string {
  return slug === "about-me" ? "yourself" : `your ${CONTEXT_DOC_TITLES[slug].toLowerCase()}`;
}
export function topicPrompt(slug: ContextDocSlug): string {
  return `What would you like me to know about ${topicNoun(slug)}?`;
}
export function parseTopic(v: string | null | undefined): ContextDocSlug | null {
  return v && (CONTEXT_DOC_SLUGS as readonly string[]).includes(v) ? (v as ContextDocSlug) : null;
}

/** 0..1 — how filled-in a Markdown context document is (headings, comments and blank lines don't count; ~150 words = complete). */
export function completeness(markdown: string, fullAtWords = 150): number {
  const body = markdown.replace(/<!--[\s\S]*?-->/g, " ");
  let words = 0;
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line === "---") continue;
    words += line.replace(/[*_`>#\-]/g, " ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  }
  return Math.max(0, Math.min(1, words / fullAtWords));
}
