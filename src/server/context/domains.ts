import type { ContextDocSlug, ContextDomain } from "@/shared/types";

/** Markdown doc slug → coarse routing domain (used to tag memories). */
export const SLUG_TO_DOMAIN: Record<ContextDocSlug, ContextDomain | null> = {
  "about-me": "identity",
  personality: "personality",
  values: "identity",
  career: "career",
  business: "business",
  goals: "goals",
  health: "health",
  fitness: "fitness",
  finances: "finance",
  relationships: "relationships",
  family: "family",
  habits: "habits",
  productivity: "productivity",
  learning: "learning",
  philosophy: "philosophy",
  spirituality: "spirituality",
  aspirations: "goals",
  "current-challenges": "goals",
  preferences: null,
  "decision-principles": "personality",
};

/** Routing domain → doc slugs whose memories belong to that doc (inverse, used by regeneration). */
export function domainsForSlug(slug: ContextDocSlug): string[] {
  const d = SLUG_TO_DOMAIN[slug];
  return [slug, ...(d ? [d] : [])];
}
