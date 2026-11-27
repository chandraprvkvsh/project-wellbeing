import type { AdvicePreferences } from "@/shared/types";
import { getPreference, setPreference } from "@/server/settings";
import { getContextDoc, saveContextDoc } from "@/server/context/docs";

export const DEFAULT_ADVICE: AdvicePreferences = { directness: "balanced", length: "balanced", stance: "balanced", style: "balanced", evidence: "balanced", horizon: "balanced" };

const START = "<!-- pw:advice:start -->";
const END = "<!-- pw:advice:end -->";

const PHRASES: Record<keyof AdvicePreferences, Record<string, string>> = {
  directness: { direct: "Be direct and plain-spoken.", balanced: "Balance directness with tact.", gentle: "Be gentle and careful in how things are put." },
  length: { concise: "Keep answers concise.", balanced: "Use a moderate level of detail.", detailed: "Give detailed, thorough answers." },
  stance: { challenge: "Challenge my thinking; don't just reassure me.", balanced: "Mix challenge and support.", reassure: "Lead with reassurance and support (while staying honest)." },
  style: { practical: "Favour practical, actionable advice.", balanced: "Mix practical and philosophical perspectives.", philosophical: "Favour reflective, philosophical framing." },
  evidence: { evidence_heavy: "Lean on evidence and research.", balanced: "Balance evidence with intuition.", intuitive: "Lean on intuition and lived experience over heavy citations." },
  horizon: { short_term: "Emphasise short-term actions and near-term focus.", balanced: "Balance short- and long-term thinking.", long_term: "Emphasise long-term consequences and direction." },
};

export async function getAdvicePreferences(): Promise<AdvicePreferences> {
  const stored = await getPreference<Partial<AdvicePreferences>>("advice");
  return { ...DEFAULT_ADVICE, ...(stored ?? {}) };
}

export function renderAdviceSection(p: AdvicePreferences): string {
  const lines = (Object.keys(PHRASES) as Array<keyof AdvicePreferences>).map((k) => `- ${PHRASES[k][p[k]]}`);
  return `${START}\n## Advice style\n${lines.join("\n")}\n${END}`;
}

export async function setAdvicePreferences(patch: Partial<AdvicePreferences>): Promise<AdvicePreferences> {
  const cur = await getAdvicePreferences();
  const next = { ...cur } as AdvicePreferences;
  for (const k of Object.keys(PHRASES) as Array<keyof AdvicePreferences>) {
    const v = patch[k];
    if (v !== undefined && v in PHRASES[k]) (next as unknown as Record<string, string>)[k] = v;
  }
  await setPreference("advice", next);
  const doc = await getContextDoc("preferences");
  const section = renderAdviceSection(next);
  const re = new RegExp(`${START}[\\s\\S]*?${END}`);
  const content = re.test(doc.content) ? doc.content.replace(re, section) : `${doc.content.replace(/\s+$/, "")}\n\n${section}\n`;
  await saveContextDoc("preferences", content, { source: "manual", changeSummary: "Updated advice style" });
  return next;
}
