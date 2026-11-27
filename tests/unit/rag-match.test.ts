import { describe, expect, it } from "vitest";
import { fuzzyScore, isIgnored, matchFile, normaliseStem, titleFromStem, tokens, type CatalogEntry } from "@/server/rag/match";

const cat: CatalogEntry[] = [
  { id: "sample-1", title: "Sample Alpha", author: "Alex Sampleton", expectedFilename: "sample-1.epub" },
  { id: "7-samples", title: "The 7 Samples of Example Builders", author: "Casey Exampleton", expectedFilename: "7-samples.epub" },
  { id: "small-samples", title: "Small Samples", author: "D. Q. Testfield", expectedFilename: "small-samples.epub" },
  { id: "sample-2", title: "Placeholder", author: "Taylor Morgan Fixture", expectedFilename: "sample-2.epub" },
  { id: "sample-notes-morgan-demoson", title: "Sample Notes", author: "Morgan Demoson (tr. Example Translator)", expectedFilename: "sample-notes-morgan-demoson.txt" },
  { id: "sample-notes-annotated", title: "Sample Notes (Annotated Edition)", author: "Morgan Demoson", expectedFilename: "sample-notes-annotated.epub" },
  { id: "handbook-cards", title: "The Example Handbook (Quick Reference Cards)", author: "Robin Stubworth (tr. Example Translator)", expectedFilename: "handbook-cards.txt" },
  { id: "compass", title: "Compass: How Explorers Navigate Unfamiliar Terrain", author: "Sam Placeholderson", expectedFilename: "compass.epub" },
  { id: "memos-travel", title: "Travel Memos", author: "Jules Mockley", expectedFilename: "memos-travel.epub" },
  { id: "memos-journey", title: "Journey Memos", author: "Jules Mockley", expectedFilename: "memos-journey.epub" },
];

describe("normaliseStem", () => {
  it("makes id-like stems and strips download noise", () => {
    expect(normaliseStem("Sample Alpha (retail)")).toBe("sample-alpha");
    // generic source/release tags in () or [] are dropped whatever they say
    expect(normaliseStem("Sample Alpha (any-site.example)")).toBe("sample-alpha");
    expect(normaliseStem("Sample Alpha [some release tag]")).toBe("sample-alpha");
    expect(normaliseStem("01 - River Maps")).toBe("river-maps");
    expect(normaliseStem("river_maps [retail]")).toBe("river-maps");
  });
  it("does not strip the number from catalogue-style ids", () => {
    expect(normaliseStem("7-samples", false)).toBe("7-samples");
  });
});

describe("matchFile", () => {
  it("matches an exact id / expected file name (any extension, case, separators)", () => {
    expect(matchFile({ stem: "Sample_1" }, cat)).toMatchObject({ kind: "match", method: "id", id: "sample-1" });
    expect(matchFile({ stem: "7-samples" }, cat)).toMatchObject({ kind: "match", method: "id", id: "7-samples" });
  });
  it("never lets a bare word hit an id that merely contains it ('samples' ≠ '7-samples')", () => {
    expect(matchFile({ stem: "samples" }, cat).kind).not.toBe("match");
  });
  it("matches the way people really name files: title + author, surname only, release tags", () => {
    expect(matchFile({ stem: "Sample Alpha - Alex Sampleton" }, cat)).toMatchObject({ kind: "match", method: "fuzzy", id: "sample-1" });
    expect(matchFile({ stem: "Placeholder - Fixture (retail) (epub)" }, cat)).toMatchObject({ kind: "match", id: "sample-2" });
    expect(matchFile({ stem: "Compass - Sam Placeholderson" }, cat)).toMatchObject({ kind: "match", id: "compass" });
    expect(matchFile({ stem: "Quick Reference Cards" }, cat)).toMatchObject({ kind: "match", id: "handbook-cards" });
  });
  it("uses the file's own metadata title when the file name is meaningless", () => {
    expect(matchFile({ stem: "scan0042", metaTitle: "Travel Memos", metaAuthor: "Jules Mockley" }, cat)).toMatchObject({ kind: "match", method: "metadata", id: "memos-travel" });
  });
  it("REPORTS ambiguity instead of guessing", () => {
    const r = matchFile({ stem: "Sample Notes" }, cat);
    expect(r.kind).toBe("ambiguous");
    if (r.kind === "ambiguous") expect(r.candidates.map((c) => c.id)).toEqual(expect.arrayContaining(["sample-notes-morgan-demoson", "sample-notes-annotated"]));
    expect(matchFile({ stem: "Mockley Memos" }, cat).kind).toBe("ambiguous");
  });
  it("returns none for unrelated files", () => {
    expect(matchFile({ stem: "my holiday photos list" }, cat).kind).toBe("none");
    expect(matchFile({ stem: "scan0001" }, cat).kind).toBe("none");
  });
  it("does not match a one-word title buried in a long unrelated name", () => {
    expect(matchFile({ stem: "compass of products price list 2024 final" }, cat).kind).not.toBe("match");
  });
});

describe("helpers", () => {
  it("tokenises without noise words", () => {
    expect(tokens("The Map of Stars (2nd edition) [epub]")).toEqual(["map", "stars"]);
  });
  it("scores a perfect title higher than a partial one", () => {
    const e = cat[0];
    expect(fuzzyScore(tokens("sample alpha alex sampleton"), e)).toBeGreaterThan(fuzzyScore(tokens("alpha"), e));
  });
  it("titleFromStem makes a readable title", () => {
    expect(titleFromStem("the_planning-ahead (retail)")).toBe("The Planning Ahead");
    expect(titleFromStem("the_planning-ahead [any release tag]")).toBe("The Planning Ahead");
  });
  it(".ingestignore patterns", () => {
    expect(isIgnored("pdf/x.pdf", ["pdf/"])).toBe(true);
    expect(isIgnored("books/x.pdf", ["pdf/"])).toBe(false);
    expect(isIgnored("books/draft-notes.md", ["*.md"])).toBe(true);
    expect(isIgnored("a.pdf", ["# comment", ""])).toBe(false);
  });
});
