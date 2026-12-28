import type { ChatStreamEvent, EvidenceItem, QueryAnalysis } from "@/shared/types";
import type { AIProvider, StreamEvent, StreamRequest } from "@/server/ai/provider";
import type { ChatDeps } from "@/server/orchestrator/deps";
import { AppError } from "@/server/errors";
import { addMessage, getMessages } from "@/server/conversations";

export const evidence = (id: string, type: EvidenceItem["type"], title: string, content: string, extra: Partial<EvidenceItem> = {}): EvidenceItem => ({
  id, label: "", type, source: { title, author: type === "BOOK" ? "An Author" : undefined }, content, relevance: 0.8, authority: 0.7, recency: 0.5, personalRelevance: 0.6, confidence: 0.85, ...extra,
});

export interface FakeState {
  calls: Record<string, number>;
  lastInstructions: string;
  lastStreamRequest?: StreamRequest;
  titleCalls: number;
  extractCalls: number;
}

export interface FakeOptions {
  analysis?: Partial<QueryAnalysis>;
  answer?: string[];
  streamEvents?: (req: StreamRequest) => AsyncGenerator<StreamEvent>;
  failStream?: AppError;
  ragThrows?: boolean;
  life?: EvidenceItem[];
  memories?: EvidenceItem[];
  knowledge?: EvidenceItem[];
  title?: string | null;
  candidates?: number;
}

export function makeDeps(opts: FakeOptions = {}): { deps: ChatDeps; state: FakeState } {
  const state: FakeState = { calls: {}, lastInstructions: "", titleCalls: 0, extractCalls: 0 };
  const hit = (k: string) => { state.calls[k] = (state.calls[k] ?? 0) + 1; };
  const answer = opts.answer ?? ["Here is a thoughtful answer ", "with a citation [K1]."];

  const provider: AIProvider = {
    name: "fake",
    async generateText() { return { text: "", usage: {}, model: "fake" }; },
    async searchWeb(req) { hit("searchWeb"); return { findings: `Findings for ${req.query}`, sources: [], queriesRun: [req.query], usage: {}, model: "fake" }; },
    async generateJSON(req) {
      hit("generateJSON");
      const a: QueryAnalysis = {
        query: "", intent: "advice", domains: ["career"], domainConfidence: 0.8, domainReason: "test", subqueries: [{ question: "runway considerations", targets: ["knowledge", "memory"] }],
        usePersonalContext: true, useKnowledge: true, useWeb: false, timeSensitive: false, sensitivities: [], correctionLikely: false, ...opts.analysis,
      };
      return { data: req.schema.parse({ intent: a.intent, domains: a.domains, domainConfidence: a.domainConfidence, domainReason: a.domainReason, subqueries: a.subqueries, usePersonalContext: a.usePersonalContext, useKnowledge: a.useKnowledge, useWeb: a.useWeb, webReason: "", timeSensitive: a.timeSensitive, sensitivities: a.sensitivities, correctionLikely: a.correctionLikely }), usage: {}, model: "fake" };
    },
    async *stream(req) {
      hit("stream");
      state.lastInstructions = req.instructions ?? "";
      state.lastStreamRequest = req;
      if (opts.failStream) throw opts.failStream;
      if (opts.streamEvents) { yield* opts.streamEvents(req); return; }
      for (const t of answer) {
        if (req.signal?.aborted) throw new AppError("bad_request", "Request cancelled.");
        yield { type: "text_delta", text: t };
      }
      yield { type: "completed", text: answer.join(""), usage: { inputTokens: 10, outputTokens: 5 }, model: "fake-model" };
    },
  };

  const deps: ChatDeps = {
    ai: () => provider,
    rag: {
      async retrieveKnowledge(input) {
        hit("rag");
        if (opts.ragThrows) throw new Error("rag exploded");
        const ev = opts.knowledge ?? [evidence("chunk-1", "BOOK", "River Maps", "Synthetic survey crews record river depth at marked stations before comparing their field notes.")];
        return { evidence: ev, candidates: ev.map((e) => ({ id: e.id, type: e.type, title: e.source.title, snippet: e.content.slice(0, 50), vectorScore: 0.8, lexicalScore: 0.4, rerankScore: 0.9, selected: true })), latencyMs: { vector: 5, rerank: 10 }, ...(input.subqueries ? {} : {}) };
      },
      async getChunkPassage() { return null; },
    },
    context: {
      async routeContext(_q, o) { hit("route"); return { domains: o?.analysis?.domains ?? ["career"], confidence: 0.8, reason: "fake" }; },
      async retrieveLifeContext() { hit("life"); return opts.life ?? [evidence("ctx:career", "PERSONAL_CONTEXT", "Career", "You want to build a company and leave your job next year.", { source: { title: "Career", contextSlug: "career" } })]; },
      async getAdvicePreferences() { return { directness: "direct", length: "concise", stance: "challenge", style: "practical", evidence: "balanced", horizon: "balanced" }; },
      async getContextDoc(slug) { return { slug, title: slug, content: `Doc for ${slug}`, version: 1, updatedAt: new Date().toISOString(), confidence: 0.7, evidenceCount: 1, generatedFromConversations: false }; },
      async listContextDocs() { return []; },
    },
    memory: {
      async retrieveMemories() { hit("memories"); return opts.memories ?? [evidence("mem-1", "MEMORY", "Memory", "User has about six months of savings runway.")]; },
      async extractMemoryCandidates() {
        hit("extract"); state.extractCalls++;
        const n = opts.candidates ?? 0;
        return { saved: [], superseded: [], candidates: Array.from({ length: n }, (_, i) => ({ id: `00000000-0000-0000-0000-00000000000${i + 1}`, type: "semantic" as const, kind: "FACT" as const, domain: "career", content: `candidate ${i}`, confidence: 0.6, importance: 0.5, permanence: "long_term" as const, status: "candidate" as const, userConfirmed: false, supersededBy: null, sourceConversationId: null, expiresAt: null, occurredAt: null, lastObservedAt: new Date().toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })) };
      },
    },
    conversationMemory: {
      async buildConversationWindow(id) {
        hit("window");
        const msgs = await getMessages(id);
        return { summary: null, recent: msgs.filter((m) => m.status === "complete" && m.content).map((m) => ({ role: m.role, content: m.content })), totalMessages: msgs.length };
      },
      async updateConversationSummaries() { hit("summaries"); },
      async generateConversationTitle() { hit("title"); state.titleCalls++; return opts.title === undefined ? "A Fake Title" : opts.title; },
      async markImportantMessages() { return 0; },
      async retrieveConversations() { hit("convs"); return [evidence("conv-1", "CONVERSATION", "Earlier chat", "Last month you discussed going part-time.")]; },
      async listRecentEvents() { return [{ at: new Date().toISOString(), kind: "memory", text: "Started a new project" }]; },
    },
  };
  return { deps, state };
}

export async function collect(run: (emit: (e: ChatStreamEvent) => void) => Promise<void>): Promise<ChatStreamEvent[]> {
  const events: ChatStreamEvent[] = [];
  await run((e) => events.push(e));
  return events;
}

export { addMessage };
