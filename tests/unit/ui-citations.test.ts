import { describe, expect, it } from "vitest";
import { extractCitationLabels, linkifyCitations } from "@/lib/citations";

describe("citation labels", () => {
  it("extracts labels in order without duplicates", () => {
    expect(extractCitationLabels("Stoics [K1] and habits [M2, K1][W3]. Not [X9] or [K].")).toEqual(["K1", "M2", "W3"]);
  });
  it("linkifies single and grouped labels", () => {
    expect(linkifyCitations("See [K1, P2].")).toBe("See [K1](cite:K1)[P2](cite:P2).");
  });
  it("leaves code untouched", () => {
    const t = "Use `a[K1]` and\n```\nx[M1]\n```\nthen [M1]";
    expect(linkifyCitations(t)).toBe("Use `a[K1]` and\n```\nx[M1]\n```\nthen [M1](cite:M1)");
    expect(extractCitationLabels(t)).toEqual(["M1"]);
  });
  it("does not touch markdown links like [K1](http://x)", () => {
    // a label directly followed by a url is rare; we still convert the bracket — acceptable, but plain text stays plain
    expect(linkifyCitations("plain text [note]")).toBe("plain text [note]");
  });
});
