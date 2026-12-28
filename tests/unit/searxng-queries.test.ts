import { describe, expect, it } from "vitest";
import { queryTerms, searchQueries, searchTerms } from "@/server/research/searxng";

// A long model-written research question must become short, topical web queries. The previous behaviour
// joined up to 16 keywords and fell back to the LAST three (usually filler), so real search engines returned
// junk and the relevance gate then rejected everything.
const LONG =
  "developments nasa artemis lunar program including mission updates partnerships planned milestones please provide sourced official reputable";

describe("web search query construction", () => {
  it("drops request filler words from the terms", () => {
    const terms = searchTerms(LONG);
    for (const filler of ["please", "provide", "sourced", "official", "reputable", "including"]) {
      expect(terms).not.toContain(filler);
    }
    expect(terms).toContain("artemis");
    expect(terms).toContain("nasa");
  });

  it("builds short queries from the leading topical terms, not the trailing filler", () => {
    const queries = searchQueries(searchTerms(LONG));
    expect(queries.length).toBeGreaterThanOrEqual(1);
    expect(queries.length).toBeLessThanOrEqual(2);
    for (const q of queries) {
      expect(q.split(" ").length).toBeLessThanOrEqual(6);
      expect(q).toContain("artemis");
      expect(q).not.toMatch(/sourced|reputable|official|please|provide/);
    }
    // the fallback is a tighter version of the first query, never the tail of the term list
    if (queries.length === 2) expect(queries[0].startsWith(queries[1])).toBe(true);
  });

  it("keeps a short question as one query", () => {
    expect(searchQueries(searchTerms("recommended adult sleep duration"))).toEqual(["recommended adult sleep duration"]);
  });

  it("returns no query for an empty term list", () => {
    expect(searchQueries([])).toEqual([]);
  });
});

describe("more filler words", () => {
  it("drops conversational filler such as 'say' from the terms", () => {
    const terms = searchTerms("what does research say about habit formation timelines");
    expect(terms).not.toContain("say");
    expect(terms).toEqual(expect.arrayContaining(["habit", "formation", "timelines"]));
  });
});

describe("query terms keep the words that change meaning", () => {
  it("keeps negations, two-letter terms and numbers", () => {
    expect(queryTerms("not safe in pregnancy")).toEqual(["not", "safe", "pregnancy"]);
    expect(queryTerms("no sugar")).toEqual(["no", "sugar"]);
    expect(queryTerms("tax in UK")).toEqual(["tax", "uk"]);
    expect(queryTerms("ibuprofen 400mg")).toEqual(["ibuprofen", "400mg"]);
    expect(queryTerms("2024 guidelines")).toEqual(["2024", "guidelines"]);
  });

  it("still drops request filler", () => {
    const t = queryTerms(LONG);
    for (const filler of ["please", "provide", "sourced", "official", "reputable", "including"]) expect(t).not.toContain(filler);
    expect(t).toContain("artemis");
  });

  it("builds the engine query from those terms", () => {
    expect(searchQueries(queryTerms("not safe in pregnancy"))).toEqual(["not safe pregnancy"]);
  });
});
