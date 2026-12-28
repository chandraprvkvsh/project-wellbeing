import { describe, expect, it, vi } from "vitest";
import type { EvidenceItem } from "@/shared/types";
import { compressPassage, detectConflicts, fuseEvidence, LabelLedger, renderEvidenceBlock, scoreEvidence } from "@/server/orchestrator/evidence";
import { extractCitedLabels, buildWhy } from "@/server/orchestrator/why";
import { analyzeQuery, heuristicAnalysis, isTrivial, USER_DOC_CUE } from "@/server/orchestrator/analyzer";

vi.mock("@/server/prompts", () => ({ loadPrompt: async () => "analyse" })); // the prompt text is not what is tested here

const ev = (id: string, type: EvidenceItem["type"], content: string, extra: Partial<EvidenceItem> = {}): EvidenceItem => ({
  id, label: "", type, source: { title: `T-${id}`, author: "A" }, content, relevance: 0.7, authority: 0.6, recency: 0.5, personalRelevance: 0.5, confidence: 0.8, ...extra,
});

describe("evidence fusion", () => {
  it("assigns typed, sequential labels and keeps source types distinct in the block", () => {
    const r = fuseEvidence(
      { personal: [ev("p1", "PERSONAL_CONTEXT", "You want to open a small bakery next year.")], memories: [ev("m1", "MEMORY", "User has five months of savings set aside.")], conversations: [],
        knowledge: [ev("k1", "BOOK", "Pat Dummerton separates what is up to us from what is not."), ev("k2", "RESEARCH", "Habits take on average 66 days to form in a 2010 study."), ev("u1", "USER_DOCUMENT", "My journal entry about running every morning.")], web: [] },
      { maxTokens: 5000 },
    );
    const labels = r.items.map((i) => i.label).sort();
    expect(labels).toEqual(["K1", "K2", "M1", "P1", "U1"]);
    const block = renderEvidenceBlock(r.items, r.conflicts);
    expect(block).toContain("LOCAL DATA — stored memories");
    expect(block).toContain("EXTERNAL KNOWLEDGE");
    expect(block).toContain("the user's own uploaded documents");
    expect(block.indexOf("LOCAL DATA — the user's life-context")).toBeLessThan(block.indexOf("EXTERNAL KNOWLEDGE"));
  });

  it("dedupes near-duplicates and identical ids", () => {
    const text = "Deep work is the ability to focus without distraction on a cognitively demanding task for long stretches.";
    const r = fuseEvidence({ personal: [], memories: [], conversations: [], knowledge: [ev("a", "BOOK", text), ev("b", "BOOK", text + " Indeed."), ev("a", "BOOK", "something totally different about stoic virtue")], web: [] }, { maxTokens: 5000 });
    expect(r.items).toHaveLength(1);
    expect(r.dropped.filter((d) => d.reason === "duplicate").length).toBe(2);
  });

  it("enforces the token budget, preferring higher-scoring items", () => {
    const topics: Record<string, string> = { lo: "gardening compost tomatoes", hi: "bakery oven pricing", mid: "marathon training recovery" };
    const big = (id: string, rel: number) => ev(id, "BOOK", `${topics[id]} discussion. `.repeat(100), { relevance: rel });
    const r = fuseEvidence({ personal: [], memories: [], conversations: [], knowledge: [big("lo", 0.2), big("hi", 0.95), big("mid", 0.6)], web: [] }, { maxTokens: 700, maxCharsPerItem: 1200 });
    expect(r.approxTokens).toBeLessThanOrEqual(700);
    expect(r.items[0].id).toBe("hi");
    expect(r.dropped.some((d) => d.reason === "budget")).toBe(true);
  });

  it("respects per-group limits and drops empty content", () => {
    const k = Array.from({ length: 5 }, (_, i) => ev(`k${i}`, "BOOK", `distinct passage number ${i} about ${["stoicism", "habits", "money", "marriage", "attention"][i]} and its consequences`));
    const r = fuseEvidence({ personal: [ev("e", "MEMORY", "   ")], memories: [], conversations: [], knowledge: k, web: [] }, { maxTokens: 9000, maxPerGroup: { knowledge: 2 } });
    expect(r.items).toHaveLength(2);
    expect(r.dropped.some((d) => d.reason === "empty")).toBe(true);
  });

  it("compresses long passages toward the query terms", () => {
    const text = "Filler sentence one is here. ".repeat(30) + "The oven cost calculation matters most for bakery decisions. " + "More filler goes here. ".repeat(30);
    const out = compressPassage(text, 300, new Set(["oven", "bakery"]));
    expect(out.length).toBeLessThanOrEqual(300);
    expect(out).toContain("oven");
  });

  it("flags polarity conflicts between different sources", () => {
    const a = ev("a", "BOOK", "Willpower is a limited resource that depletes with use across the day.", { source: { title: "Book A" } });
    const b = ev("b", "RESEARCH", "Willpower is not a limited resource; the depletion effect failed to replicate in large studies.", { source: { title: "Paper B" } });
    a.label = "K1"; b.label = "K2";
    expect(detectConflicts([a, b]).length).toBe(1);
    const block = renderEvidenceBlock([a, b], detectConflicts([a, b]));
    expect(block).toContain("POSSIBLE SOURCE CONFLICTS");
    expect(block).toContain("do not manufacture consensus");
  });

  it("ledger continues numbering for tool-surfaced evidence and returns the same label for repeats", () => {
    const l = new LabelLedger();
    expect(l.add(ev("1", "BOOK", "x")).label).toBe("K1");
    expect(l.add(ev("2", "BOOK", "y")).label).toBe("K2");
    expect(l.add(ev("1", "BOOK", "x")).label).toBe("K1");
    expect(l.add(ev("w", "WEB", "z")).label).toBe("W1");
  });

  it("scores personal items by relevance/confidence and public items by authority", () => {
    const hiAuth = scoreEvidence(ev("a", "BOOK", "x", { authority: 1 }));
    const loAuth = scoreEvidence(ev("a", "BOOK", "x", { authority: 0.1 }));
    expect(hiAuth).toBeGreaterThan(loAuth);
    expect(scoreEvidence(ev("m", "MEMORY", "x", { confidence: 0.95 }))).toBeGreaterThan(scoreEvidence(ev("m", "MEMORY", "x", { confidence: 0.2 })));
  });

  it("returns an empty block when there is no evidence", () => {
    expect(renderEvidenceBlock([])).toBe("");
  });
});

describe("citations & why", () => {
  it("extracts cited labels including grouped ones", () => {
    const s = extractCitedLabels("As you said [P1], and Pat Dummerton argues [K2, K3]. Not a label [1] or [link](http://x). [W2]");
    expect([...s].sort()).toEqual(["K2", "K3", "P1", "W2"]);
  });
  it("builds a readable why summary", () => {
    const items = [ev("c", "PERSONAL_CONTEXT", "x", { label: "P1", source: { title: "Career" } }), ev("k", "BOOK", "y", { label: "K1", source: { title: "River Maps", author: "Rowan" } })];
    const why = buildWhy({ items, cited: new Set(["K1"]), analysis: heuristicAnalysis("should I quit my job?"), tools: [{ id: "1", name: "calculate", status: "ok" }], webSources: [], degraded: [] });
    expect(why.summaryLines.join("|")).toContain("Career");
    expect(why.summaryLines.join("|")).toContain("River Maps");
    expect(why.tools).toEqual(["calculate"]);
    expect(why.personalContext[0].detail).toContain("not cited");
  });
});

describe("heuristic analysis", () => {
  it("treats greetings as trivial (no retrieval)", () => {
    expect(isTrivial("thanks!")).toBe(true);
    const a = heuristicAnalysis("hi");
    expect(a.intent).toBe("smalltalk");
    expect(a.usePersonalContext || a.useKnowledge || a.useWeb).toBe(false);
  });
  it("routes a career decision to career/business and personal context", () => {
    const a = heuristicAnalysis("Should I quit my job to open my own small business, a bakery?");
    expect(a.intent).toBe("decision");
    expect(a.domains).toEqual(expect.arrayContaining(["career", "business"]));
    expect(a.usePersonalContext).toBe(true);
    expect(a.sensitivities).toContain("finance");
    expect(a.subqueries.length).toBeGreaterThan(0);
  });
  it("does not pull personal context for a generic question", () => {
    const a = heuristicAnalysis("What does Stoicism say about things outside our control?");
    expect(a.usePersonalContext).toBe(false);
    expect(a.useKnowledge).toBe(true);
    expect(a.useWeb).toBe(false);
  });
  it("flags time-sensitive questions for web research", () => {
    const a = heuristicAnalysis("What has changed recently in the research on habit formation?");
    expect(a.useWeb).toBe(true);
    expect(a.timeSensitive).toBe(true);
  });
  it("always searches the knowledge store when the user refers to their own documents", () => {
    for (const q of ["According to my Example Club notes, when is the meeting?", "What does the PDF I uploaded say about pricing?", "In my journal I wrote about burnout — any patterns?"]) {
      expect(USER_DOC_CUE.test(q), q).toBe(true);
      expect(heuristicAnalysis(q).useKnowledge, q).toBe(true);
    }
    expect(USER_DOC_CUE.test("Should I quit my job?")).toBe(false);
  });
  it("detects corrections", () => {
    expect(heuristicAnalysis("That's no longer true, I left that job in May").correctionLikely).toBe(true);
    expect(heuristicAnalysis("That's no longer true, I left that job in May").intent).toBe("context_update");
  });
  it("knows everyday symptom words as health, also when the model names no sensitivity", async () => {
    for (const q of [
      "I have had headaches and barely sleep since the layoffs", "my chest feels tight and I feel dizzy at work",
      "I haven't slept properly in a week", "I nearly fainted on the train", "I get palpitations before standups",
    ]) {
      const h = heuristicAnalysis(q).sensitivities;
      expect(h.filter((x) => x === "health"), q).toHaveLength(1);
      for (const quick of [true, false]) {
        const data = { intent: "advice", domains: ["career"], domainConfidence: 0.9, domainReason: "", subqueries: [], sensitivities: [], usePersonalContext: true, useKnowledge: false, useWeb: false, webReason: "", timeSensitive: false, correctionLikely: false };
        const ai = () => ({ generateJSON: async () => ({ data, usage: {}, model: "fake" }) }) as never;
        const got = await analyzeQuery(q, { ai, quick });
        expect(got.domains).toEqual(["career"]); // the model's answer, not the keyword fallback
        expect(got.sensitivities, `${q} quick=${quick}`).toContain("health");
      }
    }
    expect(heuristicAnalysis("What does Stoicism say about things outside our control?").sensitivities).toEqual([]);
  });
  it("detects health/mental-health sensitivity", () => {
    expect(heuristicAnalysis("I've had chest pain for two days").sensitivities).toContain("health");
    expect(heuristicAnalysis("I feel hopeless and overwhelmed lately").sensitivities).toContain("mental_health");
  });
});
