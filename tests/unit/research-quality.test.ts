import { describe, expect, it } from "vitest";
import { assessSource, coerceIsoDate, extractDate, normalizeUrl, recencyScore } from "@/server/research/quality";
import { looksPersonal, scrubQuery } from "@/server/research/anonymize";
import { jaccard, mergeClaims, rankClaims, scoreClaim, type RawClaim } from "@/server/research/claims";
import { SourceRegistry, annotateFindings, fallbackClaimsFromFindings } from "@/server/research/aggregate";
import type { Claim } from "@/server/research/types";

const ASOF = new Date("2026-10-01T00:00:00Z");

describe("source quality heuristics", () => {
  it("ranks official > academic > reputable > blog/community > content farm", () => {
    const q = (u: string, t = "") => assessSource(u, t);
    expect(q("https://www.sec.gov/news/press").tier).toBe("primary");
    expect(q("https://data.bls.gov/x").tier).toBe("primary");
    expect(q("https://pmc.ncbi.nlm.nih.gov/articles/PMC1/").tier).toBe("academic");
    expect(q("https://www.cs.stanford.edu/paper").tier).toBe("academic");
    expect(q("https://www.reuters.com/business/x").tier).toBe("reputable");
    expect(q("https://medium.com/@someone/post").tier).toBe("blog");
    expect(q("https://www.reddit.com/r/startups/x").tier).toBe("community");
    expect(q("https://best-tips.xyz/top-10-ways").tier).toBe("content_farm");
    const order = ["https://www.sec.gov/a", "https://nature.com/a", "https://www.reuters.com/a", "https://medium.com/a", "https://reddit.com/a", "https://best-tips.xyz/top-10-ways"].map((u) => q(u).quality);
    expect([...order].sort((a, b) => b - a)).toEqual(order);
  });
  it("penalises listicle/sponsored URLs and press releases, and reports reasons", () => {
    const base = assessSource("https://www.reuters.com/business/funding");
    const farm = assessSource("https://www.reuters.com/business/top-10-best-funding-sites");
    expect(farm.quality).toBeLessThan(base.quality);
    expect(farm.reasons.join(" ")).toMatch(/listicle/);
    const pr = assessSource("https://www.prnewswire.com/news-releases/acme-raises");
    expect(pr.reasons.join(" ")).toMatch(/press release/);
    expect(assessSource("https://unknown-site.example/page").reasons.join(" ")).toMatch(/neutral/);
  });
  it("normalises URLs for de-duplication", () => {
    const a = normalizeUrl("https://www.Example.com/a/b/?utm_source=openai&x=1#frag");
    const b = normalizeUrl("https://example.com/a/b?x=1&utm_campaign=z");
    expect(a).toBe(b);
    expect(normalizeUrl("https://m.example.com/a/")).toBe(normalizeUrl("https://example.com/a"));
  });
  it("extracts dates from URLs, titles and snippets and scores recency", () => {
    expect(extractDate("https://x.com/2026/03/12/story")).toBe("2026-03-12");
    expect(extractDate("https://x.com/p", "Report published 5 March 2026")).toBe("2026-03-05");
    expect(extractDate("https://x.com/p", "Updated Mar 2026")).toBe("2026-03-01");
    expect(extractDate("https://x.com/p", "published 2025-11-03")).toBe("2025-11-03");
    expect(extractDate("https://x.com/p", "no date here")).toBeNull();
    const fresh = recencyScore("2026-09-20", ASOF)!;
    const old = recencyScore("2023-01-01", ASOF)!;
    expect(fresh).toBeGreaterThan(0.9);
    expect(old).toBeLessThan(0.1);
    expect(recencyScore(null, ASOF)).toBeNull();
  });
});

describe("query anonymisation", () => {
  it("removes emails, phones, card/ssn/long numbers and IPs", () => {
    const r = scrubQuery("funding for jane.doe@acme.com call +1 415-555-0199 card 4111 1111 1111 1111 ssn 123-45-6789 id 123456789012 ip 10.0.0.1 in 2026");
    expect(r.query).not.toMatch(/@|555|4111|123-45|123456789|10\.0\.0\.1/);
    expect(r.query).toContain("2026");
    expect(r.removed).toEqual(expect.arrayContaining(["email", "card_number", "ssn", "long_number", "ip_address"]));
  });
  it("keeps clean queries intact, truncates very long ones and flags first-person phrasing", () => {
    expect(scrubQuery("startup funding trends 2026").query).toBe("startup funding trends 2026");
    expect(scrubQuery("word ".repeat(200)).query.length).toBeLessThanOrEqual(220);
    expect(looksPersonal("should I quit my job")).toBe(true);
    expect(looksPersonal("startup funding trends 2026")).toBe(false);
  });
});

describe("claims: merge, score, rank", () => {
  it("merges near-duplicate claims and unions their sources", () => {
    const merged = mergeClaims([
      { text: "Seed funding fell 12% year over year in Q1 2026", sourceIds: ["a"], timeSensitivity: "volatile" },
      { text: "Seed funding fell by 12% year over year in Q1 2026 in the US", sourceIds: ["b"], timeSensitivity: "dated" },
      { text: "Median seed round was $3.4M", sourceIds: ["c"], timeSensitivity: "dated" },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0].sourceIds.sort()).toEqual(["a", "b"]);
    expect(merged[0].timeSensitivity).toBe("volatile");
    expect(jaccard("alpha beta", "gamma delta")).toBe(0);
  });
  const reg = () => {
    const r = new SourceRegistry(ASOF);
    r.add({ url: "https://www.reuters.com/business/2026/09/20/a", title: "Reuters", domain: "reuters.com", cited: true });
    r.add({ url: "https://pitchbook.com/news/2026/09/01/b", title: "PitchBook", domain: "pitchbook.com", cited: true });
    r.add({ url: "https://medium.com/@x/2022/01/05/c", title: "A blog", domain: "medium.com", cited: true });
    r.add({ url: "https://www.sec.gov/files/d", title: "SEC", domain: "sec.gov", cited: true });
    return r;
  };
  it("scores confidence from domain agreement, quality and freshness", () => {
    const r = reg();
    const ids = r.list().map((s) => s.id);
    const two = scoreClaim({ text: "x", sourceIds: [ids[0], ids[1]], timeSensitivity: "volatile" }, r.asMap(), ASOF);
    expect(two.confidence).toBe("high");
    expect(two.agreement).toBe(2);
    const blog = scoreClaim({ text: "x", sourceIds: [ids[2]], timeSensitivity: "stable" }, r.asMap(), ASOF);
    expect(blog.confidence).toBe("low");
    const official = scoreClaim({ text: "x", sourceIds: [ids[3]], timeSensitivity: "stable" }, r.asMap(), ASOF);
    expect(official.confidence).toBe("high");
    // volatile claim supported only by an undated/old source is stale and downgraded
    const stale = scoreClaim({ text: "x", sourceIds: [ids[3]], timeSensitivity: "volatile" }, r.asMap(), ASOF);
    expect(stale.stale).toBe(true);
    expect(stale.confidence).not.toBe("high");
    // …unless the claim itself says its data is recent (sources are often undated): no longer stale
    const fresh = scoreClaim({ text: "x", sourceIds: [ids[3]], timeSensitivity: "volatile", asOf: "2026-09-15" }, r.asMap(), ASOF);
    expect(fresh.stale).toBe(false);
    expect(fresh.confidence).toBe("medium"); // volatile + single domain is never "high", however good the source
    expect(fresh.asOf).toBe("2026-09-15");
    const oldData = scoreClaim({ text: "x", sourceIds: [ids[3]], timeSensitivity: "volatile", asOf: "2024-01-15" }, r.asMap(), ASOF);
    expect(oldData.stale).toBe(true);
    const none = scoreClaim({ text: "x", sourceIds: ["missing"], timeSensitivity: "stable" }, r.asMap(), ASOF);
    expect(none.confidence).toBe("low");
  });
  it("coerces partial claim dates", () => {
    expect(coerceIsoDate("2026-06-30")).toBe("2026-06-30");
    expect(coerceIsoDate("2026-06")).toBe("2026-06-15");
    expect(coerceIsoDate("2026")).toBe("2026-07-01");
    expect(coerceIsoDate("Q1 2026")).toBeNull();
    expect(coerceIsoDate(null)).toBeNull();
  });
  it("ranks by confidence, then agreement", () => {
    const c = (id: string, confidence: Claim["confidence"], agreement: number): Claim => ({ id, text: id, sourceIds: [id], agreement, confidence, timeSensitivity: "stable", asOf: null, stale: false });
    expect(rankClaims([c("a", "low", 3), c("b", "high", 1), c("c", "high", 2)]).map((x) => x.id)).toEqual(["c", "b", "a"]);
  });
});

describe("source registry + findings annotation", () => {
  it("de-duplicates sources across searches and merges cited/title/date info", () => {
    const r = new SourceRegistry(ASOF);
    const a = r.add({ url: "https://www.example.com/news/2026/03/04/story?utm_source=openai", title: "example.com", domain: "example.com", cited: false, query: "q1" });
    const b = r.add({ url: "https://example.com/news/2026/03/04/story", title: "The Real Title", domain: "example.com", cited: true, query: "q2", snippet: "s" });
    expect(r.size).toBe(1);
    expect(a).toBe(b);
    expect(b.cited).toBe(true);
    expect(b.title).toBe("The Real Title");
    expect(b.queries).toEqual(["q1", "q2"]);
    expect(b.publishedAt).toBe("2026-03-04");
  });
  it("replaces inline markdown citations with stable [S#] markers and strips unknown links", () => {
    const r = new SourceRegistry(ASOF);
    r.add({ url: "https://www.reuters.com/a", title: "R", domain: "reuters.com" });
    const text = annotateFindings("- Seed funding fell twelve percent year over year ([reuters.com](https://www.reuters.com/a?utm_source=openai)).\n- Another claim from a source we never registered ([x.com](https://unknown.example/z)).", r, 5000);
    expect(text).toContain("[S1]");
    expect(text).not.toContain("http");
    const fb = fallbackClaimsFromFindings(text, r);
    expect(fb).toHaveLength(1);
    expect(fb[0].sourceIds).toEqual([r.byNumber(1)!.id]);
    expect(fb[0].text).not.toMatch(/\[S/);
  });
  it("truncates annotated findings to the cap", () => {
    expect(annotateFindings("x".repeat(500), new SourceRegistry(ASOF), 100)).toHaveLength(100);
  });
});

void ({} as RawClaim);
