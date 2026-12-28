import { afterEach, describe, expect, it } from "vitest";
import { fuse, fusionConfig, buildOrTsQuery, buildSimpleTsQuery } from "@/server/rag/search";
import { needsRewrite } from "@/server/rag/rewrite";
import type { RawHit } from "@/server/rag/types";

const hit = (id: string, over: Partial<RawHit> = {}): RawHit => ({
  chunkId: id, documentId: "d", sourceId: "s", chunkIndex: 0, content: id, title: "t", author: null, chapter: null, section: null, publicationYear: null, docType: null, visibility: "PUBLIC",
  sourceTitle: "t", sourceType: "book", category: "c", authority: 0.5, license: null, tier: null, suspicious: false, duplicate: false, vectorScore: null, lexicalScore: null, vectorRank: null, lexicalRank: null, fusedScore: 0, ...over,
});
const V = (ids: string[]) => ids.map((id, i) => hit(id, { vectorScore: 0.9 - i * 0.05, vectorRank: i + 1 }));
const L = (ids: string[]) => ids.map((id, i) => hit(id, { lexicalScore: 0.8 - i * 0.05, lexicalRank: i + 1 }));
const original = { ...fusionConfig };
afterEach(() => Object.assign(fusionConfig, original));

describe("reciprocal-rank fusion", () => {
  it("ranks passages found by BOTH retrievers above single-retriever hits and normalises to 0..1", () => {
    const out = fuse(V(["a", "b", "c"]), L(["c", "d"]));
    expect(out[0].chunkId).toBe("c"); // rank 3 in vector + rank 1 in lexical beats vector-only rank 1 with these weights? check order is stable & scores bounded
    for (const h of out) expect(h.fusedScore).toBeGreaterThan(0), expect(h.fusedScore).toBeLessThanOrEqual(1);
    expect(out.find((h) => h.chunkId === "c")!.vectorRank).toBe(3);
    expect(out.find((h) => h.chunkId === "c")!.lexicalRank).toBe(1);
  });
  it("matches the RRF formula for custom k and weights", () => {
    Object.assign(fusionConfig, { k: 10, wVector: 0.5, wLexical: 0.5 });
    const out = fuse(V(["a"]), L(["a"]));
    const expected = (0.5 / 11 + 0.5 / 11) / ((0.5 + 0.5) / 11);
    expect(out[0].fusedScore).toBeCloseTo(expected, 10);
    expect(out[0].fusedScore).toBeCloseTo(1, 10);
  });
  it("a lone signal is normalised against that signal only (lexical-only fallback still reaches 1.0)", () => {
    expect(fuse([], L(["x", "y"]))[0].fusedScore).toBeCloseTo(1, 10);
    expect(fuse(V(["x"]), [])[0].fusedScore).toBeCloseTo(1, 10);
    expect(fuse([], [])).toEqual([]);
  });
  it("weights shift the ranking: vector-heavy vs lexical-heavy", () => {
    Object.assign(fusionConfig, { wVector: 0.9, wLexical: 0.1 });
    expect(fuse(V(["v1", "v2"]), L(["l1", "l2"]))[0].chunkId).toBe("v1");
    Object.assign(fusionConfig, { wVector: 0.1, wLexical: 0.9 });
    expect(fuse(V(["v1", "v2"]), L(["l1", "l2"]))[0].chunkId).toBe("l1");
  });
});

describe("query builders", () => {
  it("english tsquery keeps safe ascii tokens only", () => {
    expect(buildOrTsQuery("How do habits form? (a & b | c) '; DROP TABLE x")).toBe("how | habits | form | drop | table");
    expect(buildOrTsQuery("??")).toBeNull();
  });
  it("simple tsquery supports any script and quotes tokens (no injection through quotes)", () => {
    expect(buildSimpleTsQuery("Привет мир 你好 مرحبا")).toBe("'привет' | 'мир' | '你好' | 'مرحبا'");
    expect(buildSimpleTsQuery("it's o'clock ' | & !")).toBe("'it' | 'clock'".replace("'it'", "'it'")); // single quotes split tokens, nothing reaches tsquery syntax
    expect(buildSimpleTsQuery("a")).toBeNull();
  });
});

describe("follow-up detection (no model call)", () => {
  const turns = [{ role: "user" as const, content: "What does Mockley say about anger?" }, { role: "assistant" as const, content: "He argues anger is a temporary madness…" }];
  it("flags short/anaphoric/continuation messages", () => {
    for (const q of ["why?", "and the second one?", "What about Pat Dummerton?", "How does that apply to work?", "Can you explain it more simply?", "tell me more", "what about the first point", "And in marriage?"]) expect(needsRewrite(q, turns), q).toBe(true);
  });
  it("leaves self-contained questions alone", () => {
    for (const q of ["How do I build a daily meditation habit that survives travel?", "What is the Stoic view of death?", "Explain the efficient market hypothesis in simple terms for a new investor please", "Summarise Nicomachean Ethics book one"]) expect(needsRewrite(q, turns), q).toBe(false);
  });
  it("never rewrites without conversation history", () => {
    expect(needsRewrite("why?", [])).toBe(false);
  });
});

describe("language detection", () => {
  it("non-Latin scripts are 'other'; English is 'en'; short text defaults to English", async () => {
    const { detectLanguage } = await import("@/server/rag/clean");
    expect(detectLanguage("Привычка — это поведение, которое повторяется в одной и той же обстановке до тех пор, пока не станет автоматическим. ".repeat(3)).language).toBe("other");
    expect(detectLanguage("这是一个关于习惯形成的简短指南，习惯是在稳定环境中重复直到自动化的行为。".repeat(5)).language).toBe("other");
    expect(detectLanguage("هذه عادة تتكرر في نفس السياق حتى تصبح تلقائية تماما ويصبح من السهل فعلها كل يوم ".repeat(4)).language).toBe("other");
    expect(detectLanguage("A habit is a behaviour that has been repeated in a stable context until it runs automatically, with little thought. ".repeat(4)).language).toBe("en");
    expect(detectLanguage("Les habitudes se forment par la répétition dans un contexte stable jusqu'à ce que le comportement devienne automatique. ".repeat(4)).language).toBe("other");
    expect(detectLanguage("short").language).toBe("en");
  });
});
