import { describe, expect, it } from "vitest";
import { routeContextSync } from "@/server/context/router";
import { addBullets, segmentNarrative } from "@/server/context";
import { isTemplateOnly, splitSections, templateFor } from "@/server/context/templates";
import { orTsQuery } from "@/server/util/fts";
import { tokenJaccard } from "@/server/util/similarity";

describe("ContextRouter", () => {
  it("routes career questions to career", () => {
    const r = routeContextSync("Should I leave my job to focus on my startup?");
    expect(r.domains).toContain("career");
    expect(r.confidence).toBeGreaterThan(0.5);
  });
  it("routes relationship questions", () => {
    expect(routeContextSync("I had a huge fight with my girlfriend, what should I do?").domains).toContain("relationships");
  });
  it("routes fitness and finance", () => {
    expect(routeContextSync("How should I structure my workout plan? I want to build muscle").domains).toContain("fitness");
    expect(routeContextSync("Can I afford to buy a house with my savings and debt?").domains).toContain("finance");
  });
  it.each(["What is the capital of France?", "Explain how photosynthesis works", "What does Stoicism say about things outside our control?", "How do habits form?", "Summarise the plot of Hamlet"])(
    "injects NO private context for generic question: %s",
    (q) => {
      const r = routeContextSync(q);
      expect(r.domains).toEqual([]);
      expect(r.confidence).toBeLessThan(0.3);
    },
  );
  it("handles questions about the user as a whole", () => {
    expect(routeContextSync("What should I focus on this week?").domains).toEqual(expect.arrayContaining(["goals"]));
    expect(routeContextSync("What patterns do you notice about me?").domains.length).toBeGreaterThan(0);
  });
  it("respects query analysis saying no personal context is needed", () => {
    const r = routeContextSync("What is the capital of France?", {
      analysis: { query: "", intent: "factual", domains: [], domainConfidence: 0.9, domainReason: "", subqueries: [], usePersonalContext: false, useKnowledge: false, useWeb: false, timeSensitive: false, sensitivities: [], correctionLikely: false },
    });
    expect(r.domains).toEqual([]);
  });
  it("merges analysis domains when personal context is wanted", () => {
    const r = routeContextSync("Help me decide", {
      analysis: { query: "", intent: "decision", domains: ["career", "finance"], domainConfidence: 0.8, domainReason: "career & money", subqueries: [], usePersonalContext: true, useKnowledge: true, useWeb: false, timeSensitive: false, sensitivities: [], correctionLikely: false },
    });
    expect(r.domains).toEqual(expect.arrayContaining(["career", "finance"]));
  });
});

describe("context templates & helpers", () => {
  it("fresh templates are template-only; real content is not", () => {
    expect(isTemplateOnly(templateFor("career"))).toBe(true);
    expect(isTemplateOnly(templateFor("career") + "\nI work as a nurse.\n")).toBe(false);
  });
  it("splits sections by heading and strips comments", () => {
    const s = splitSections("# Career\n<!-- hidden -->\n\n## Facts\n- Works as a primary-school teacher\n\n## Goals\n- Open a small bakery in two years\n", "Career");
    expect(s.map((x) => x.heading)).toEqual(["Facts", "Goals"]);
    expect(s[0].content).not.toContain("hidden");
  });
  it("addBullets appends to an existing section and creates missing ones, never deleting text", () => {
    const md = "# Goals\n\n## Facts\n- a real fact the user wrote\n\n## Beliefs\n- old belief\n";
    const out = addBullets(addBullets(md, "Facts", ["new fact"]), "Goals", ["new goal"]);
    expect(out).toContain("- a real fact the user wrote\n- new fact");
    expect(out).toContain("## Goals\n- new goal");
    expect(out).toContain("- old belief");
  });
  it("segments huge narratives with overlap and never loses text", () => {
    const para = "I grew up in a small town and learned early that work matters. ".repeat(20);
    const text = Array.from({ length: 30 }, (_, i) => `${para} Paragraph marker ${i}.`).join("\n\n");
    const chunks = segmentNarrative(text);
    expect(chunks.length).toBeGreaterThan(3);
    for (let i = 0; i < 30; i++) expect(chunks.some((c) => c.includes(`marker ${i}.`))).toBe(true);
    expect(Math.max(...chunks.map((c) => c.length))).toBeLessThan(7000);
    expect(segmentNarrative("short text")).toEqual(["short text"]);
  });
  it("builds OR tsqueries and jaccard similarity", () => {
    expect(orTsQuery("What should I do about my career change?")).toBe("career | change");
    expect(orTsQuery("the and of")).toBeNull();
    expect(tokenJaccard("User works at Acme as an engineer", "User works as an engineer at Acme")).toBeGreaterThan(0.8);
  });
});
