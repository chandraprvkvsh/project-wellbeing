/** The research_web tool emits changing progress summaries; map them onto a calm four-step stepper. */
export const RESEARCH_STEPS = ["Planning", "Searching", "Cross-checking", "Checking for gaps"] as const;

/** Returns the active step index (0-3), or -1 if the text isn't a research progress line. */
export function researchStepFromSummary(summary?: string | null): number {
  if (!summary) return -1;
  const s = summary.toLowerCase();
  if (/following up|checking for gaps|gap/.test(s)) return 3;
  if (/cross-check|aggregat|comparing|sources?\b.*(claim|check)/.test(s)) return 2;
  if (/^\s*plan/.test(s)) return 0; // "Planning searches…" must not read as the search step
  if (/search/.test(s)) return 1;
  return -1;
}

export const isResearchTool = (name: string) => name === "research_web" || name === "web_search" || name === "search_web";
