import { z } from "zod";
import { CONTEXT_DOC_TITLES, type ContextDocDTO, type ContextDocSlug, type ContextEvidenceStatement } from "@/shared/types";
import type { ProfileSummaryDTO } from "@/shared/api";
import { ai, resolveUtilityModel } from "@/server/ai";
import { AppError } from "@/server/errors";
import { loadPrompt } from "@/server/prompts";
import { getPreference, setPreference } from "@/server/settings";
import { normalizeText, tokenJaccard } from "@/server/util/similarity";
import { listMemories } from "@/server/memory/store";
import { domainsForSlug } from "@/server/context/domains";
import { getContextDoc, listContextDocs, listContextVersions, saveContextDoc } from "@/server/context/docs";
import { isTemplateOnly, stripComments } from "@/server/context/templates";

const RegenSchema = z.object({ content: z.string(), change_summary: z.string() });

/** Lines of user-written content that a rewrite must not silently lose. */
function userLines(md: string): string[] {
  return stripComments(md)
    .replace(/<!-- pw:advice:start -->[\s\S]*?<!-- pw:advice:end -->/g, "")
    .split("\n")
    .map((l) => l.replace(/^\s*[-*]\s+/, "").trim())
    .filter((l) => l.length >= 15 && !l.startsWith("#"));
}

export async function regenerateContextDoc(slug: ContextDocSlug): Promise<ContextDocDTO> {
  const doc = await getContextDoc(slug);
  const versions = await listContextVersions(slug);
  const evidence = new Map<string, ContextEvidenceStatement>();
  for (const v of versions) for (const e of v.evidence) evidence.set(normalizeText(e.statement), e);
  const domains = domainsForSlug(slug);
  const memories = (await listMemories({ status: "active", limit: 300 })).filter((m) => m.domain && domains.includes(m.domain)).slice(0, 40);
  if (isTemplateOnly(doc.content) && evidence.size === 0 && memories.length === 0) throw new AppError("bad_request", "There is nothing to regenerate from yet. Add some context or have a few conversations first.");

  const { model } = resolveUtilityModel();
  const r = await ai().generateJSON({
    model,
    reasoningEffort: "medium",
    purpose: "context-regenerate",
    instructions: await loadPrompt("context-regeneration"),
    schemaName: "context_regeneration",
    schema: RegenSchema,
    input: `Document: ${CONTEXT_DOC_TITLES[slug]} (${slug}.md)\n\n<current_document>\n${doc.content}\n</current_document>\n\n<evidence_statements>\n${[...evidence.values()].slice(0, 80).map((e) => `- [${e.kind}, conf ${e.confidence}, ${e.permanence}] ${e.statement}`).join("\n") || "(none)"}\n</evidence_statements>\n\n<active_memories>\n${memories.map((m) => `- [${m.kind}, conf ${m.confidence}] ${m.content}`).join("\n") || "(none)"}\n</active_memories>`,
  });
  let content = r.data.content.trim() + "\n";
  // Safety net: never silently drop what the user wrote.
  const newLines = userLines(content);
  const dropped = userLines(doc.content).filter((l) => !newLines.some((n) => normalizeText(n).includes(normalizeText(l)) || tokenJaccard(n, l) >= 0.6));
  if (dropped.length) content = `${content.replace(/\s+$/, "")}\n\n## Preserved from previous version\n${dropped.map((l) => `- ${l}`).join("\n")}\n`;
  const ev: ContextEvidenceStatement[] = memories.map((m) => ({ statement: m.content, kind: m.kind, confidence: m.confidence, permanence: m.permanence, source: "memory", sourceRef: m.id, userConfirmed: m.userConfirmed, lastObserved: m.lastObservedAt }));
  return saveContextDoc(slug, content, { source: "regenerate", changeSummary: r.data.change_summary.slice(0, 300), evidence: [...evidence.values(), ...ev].slice(0, 200) });
}

// ---------------------------------------------------------------- profile summary
const ProfileSchema = z.object({ sections: z.array(z.object({ heading: z.string(), body: z.string() })) });
type StoredProfile = NonNullable<ProfileSummaryDTO["profile"]>;

export async function getProfileSummary(): Promise<ProfileSummaryDTO> {
  const p = await getPreference<StoredProfile>("profile.summary");
  return { profile: p ?? null };
}

export async function regenerateProfileSummary(): Promise<ProfileSummaryDTO> {
  const docs = (await listContextDocs()).filter((d) => !isTemplateOnly(d.content));
  const memories = (await listMemories({ status: "active", limit: 60 })).filter((m) => m.kind !== "HYPOTHESIS" || m.confidence >= 0.4);
  if (!docs.length && !memories.length) throw new AppError("bad_request", "Add some life context (or have a few conversations) before generating a profile.");
  const { model } = resolveUtilityModel();
  const r = await ai().generateJSON({
    model,
    reasoningEffort: "medium",
    purpose: "profile-summary",
    instructions: await loadPrompt("profile-summary"),
    schemaName: "profile_summary",
    schema: ProfileSchema,
    input: `<context_documents>\n${docs.map((d) => `### ${d.title}\n${stripComments(d.content).slice(0, 2500)}`).join("\n\n")}\n</context_documents>\n\n<memories>\n${memories.map((m) => `- [${m.kind}, ${m.permanence}, conf ${m.confidence}] ${m.content}`).join("\n")}\n</memories>`,
  });
  const profile: StoredProfile = {
    sections: r.data.sections.filter((s) => s.heading.trim() && s.body.trim()),
    generatedAt: new Date().toISOString(),
    basedOn: { docVersions: docs.reduce((n, d) => n + d.version, 0), memories: memories.length },
  };
  await setPreference("profile.summary", profile);
  return { profile };
}
