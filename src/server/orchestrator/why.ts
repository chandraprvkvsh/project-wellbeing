import type { DebugCandidate, EvidenceItem, QueryAnalysis, ToolActivity, WebSource, WhyThisAnswer } from "@/shared/types";
import type { SourceConflict } from "@/server/orchestrator/evidence";

/** Labels the answer actually cites inline: [K1], [P2, M1] … */
export function extractCitedLabels(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\[([^\]\n]{1,80})\]/g)) {
    for (const tok of m[1].split(/[,;\s]+/)) if (/^[PMCKUW]\d{1,3}$/.test(tok)) out.add(tok);
  }
  return out;
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

export function buildWhy(input: {
  items: EvidenceItem[];
  cited: Set<string>;
  analysis: QueryAnalysis;
  tools: ToolActivity[];
  webSources: WebSource[];
  conflicts?: SourceConflict[];
  degraded?: string[];
}): WhyThisAnswer {
  const { items, cited, analysis } = input;
  const detail = (e: EvidenceItem) => `${e.source.title}${e.source.author ? ` — ${e.source.author}` : ""}${cited.size && !cited.has(e.label) ? " (retrieved, not cited)" : ""}`;
  const pick = (types: EvidenceItem["type"][]) => items.filter((i) => types.includes(i.type)).map((e) => ({ label: e.label, detail: detail(e) }));
  const personalContext = pick(["PERSONAL_CONTEXT"]);
  const memories = pick(["MEMORY"]);
  const conversations = pick(["CONVERSATION"]);
  const knowledge = pick(["BOOK", "RESEARCH"]);
  const userDocuments = pick(["USER_DOCUMENT"]);
  const web = input.webSources.filter((s) => s.cited !== false).map((s, i) => ({ label: `W${i + 1}`, detail: `${s.title} (${s.domain})` }));
  const toolNames = [...new Set(input.tools.filter((t) => t.status !== "running").map((t) => t.name))];

  const summaryLines: string[] = [];
  if (personalContext.length) summaryLines.push(`Your life context: ${[...new Set(items.filter((i) => i.type === "PERSONAL_CONTEXT").map((i) => i.source.title))].join(", ")}`);
  if (memories.length) summaryLines.push(plural(memories.length, "stored memory", "stored memories"));
  if (conversations.length) summaryLines.push(plural(conversations.length, "earlier conversation"));
  if (userDocuments.length) summaryLines.push(plural(userDocuments.length, "of your own document"));
  if (knowledge.length) {
    const titles = [...new Set(items.filter((i) => i.type === "BOOK" || i.type === "RESEARCH").map((i) => i.source.title))];
    summaryLines.push(`${plural(knowledge.length, "knowledge passage")} from ${titles.slice(0, 3).join("; ")}${titles.length > 3 ? ` +${titles.length - 3} more` : ""}`);
  }
  if (web.length) summaryLines.push(plural(web.length, "current web source"));
  if (toolNames.length) summaryLines.push(`Tools: ${toolNames.join(", ")}`);

  const considerations: string[] = [];
  for (const s of analysis.subqueries.slice(0, 5)) considerations.push(s.question);
  if (analysis.sensitivities.length) considerations.push(`Safety-aware guidance applied (${analysis.sensitivities.join(", ")})`);
  for (const c of input.conflicts ?? []) considerations.push(`Possible disagreement between sources ${c.a} and ${c.b} on “${c.topic}”`);
  if (input.degraded?.length) considerations.push(`Some retrieval was unavailable: ${input.degraded.join(", ")}`);

  return { personalContext, memories, conversations, knowledge, userDocuments, web, tools: toolNames, considerations, summaryLines };
}

export function evidenceToDebug(items: EvidenceItem[], selectedIds: Set<string>, dropReasons: Map<string, string>): DebugCandidate[] {
  return items.map((e) => ({
    id: e.id,
    type: e.type,
    title: e.source.title,
    snippet: e.content.slice(0, 180),
    vectorScore: e.scores?.vector,
    lexicalScore: e.scores?.lexical,
    fusedScore: e.scores?.fused,
    rerankScore: e.scores?.rerank,
    finalScore: e.scores?.final,
    selected: selectedIds.has(`${e.type}:${e.id}`),
    dropReason: selectedIds.has(`${e.type}:${e.id}`) ? undefined : dropReasons.get(e.id),
  }));
}
