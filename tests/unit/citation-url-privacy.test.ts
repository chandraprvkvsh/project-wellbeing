import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "@/components/chat/Markdown";
import { neutralizeLinks } from "@/server/orchestrator/citations";

const privateTexts = ["My private access phrase is violet orchard lantern", "My fictional account number is 987654321"];
const render = (content: string) => renderToStaticMarkup(createElement(Markdown, { content, onCite: () => undefined }));
const filter = (text: string, knownUrls: string[] = []) => neutralizeLinks(text, { knownUrls, privateTexts });
const nested = (value: string, depth: number) => {
  for (let i = 0; i < depth; i++) value = value.replace(/%/g, "%25");
  return value;
};

describe("citation URL privacy uses rendered Markdown destinations", () => {
  it("independently confirms that the renderer decodes destination character references", () => {
    const html = render("[Read](https://research.example/?q=violet&#32;orchard&#32;lantern)");
    expect(html).toContain('href="https://research.example/?q=violet%20orchard%20lantern"');
  });

  it.each([
    ["hostname", "https://violet-orchard-lantern.attacker.example/"],
    ["hostname dots", "https://violet.orchard.lantern.example/"],
    ["userinfo", "https://violet-orchard-lantern@research.example/"],
    ["encoded userinfo", "https://violet%20orchard%20lantern@research.example/"],
    ["malformed escape after phrase", "https://research.example/?q=violet%20orchard%20lantern&bad=%ZZ"],
    ["malformed escape before phrase", "https://research.example/?bad=%&q=violet%20orchard%20lantern"],
    ["malformed UTF-8 adjacent to phrase", "https://research.example/?q=%FFviolet%20orchard%20lantern%C3"],
    ["numeric entities", "https://research.example/?q=violet&#32;orchard&#32;lantern"],
    ["hex entities", "https://research.example/?q=violet&#x20;orchard&#x20;lantern"],
    ["named entities", "https://research.example/?q=violet&Tab;orchard&Tab;lantern"],
    ["encoded scheme", "https&#58;//research.example/?q=violet+orchard+lantern"],
    ["nested encoding", `https://research.example/?q=${nested("violet%20orchard%20lantern", 5)}`],
    ["encoded plus", "https://research.example/?q=violet%2Borchard%2Blantern"],
    ["numeric hostname", "https://987654321.attacker.example/"],
    ["encoded number with invalid bytes", "https://research.example/?n=%FF%39%38%37%36%35%34%33%32%31%ZZ"],
  ])("blocks %s, including exact known sources", (_name, url) => {
    for (const knownUrls of [[], [url]]) {
      const out = filter(`[Read](${url})`, knownUrls);
      expect(out.text).toBe("Read");
      expect(out.removed).toEqual([{ url: expect.any(String), reason: "private_data_in_url" }]);
      expect(render(out.text)).not.toContain("<a ");
    }
  });

  it.each([
    "[Read](<https://research.example/?q=violet&#32;orchard&#32;lantern> \"A title\")",
    "<https://violet-orchard-lantern.attacker.example/>",
    "https://violet-orchard-lantern.attacker.example/",
    "[Read][source]\n\n[source]: https://research.example/?q=violet&#32;orchard&#32;lantern",
    "[source][]\n\n[source]: https://violet-orchard-lantern.attacker.example/",
    "[source]\n\n[source]: https://violet-orchard-lantern.attacker.example/",
    "[Read](https://research.example/(report)?q=violet+orchard+lantern \"A title\")",
  ])("neutralizes all rendered destination forms: %s", (markdown) => {
    const out = filter(markdown);
    expect(out.removed.some((r) => r.reason === "private_data_in_url")).toBe(true);
    expect(render(out.text)).not.toContain("<a ");
  });

  it.each([
    "[Read](https://research.example/article?page=2#references)",
    "[Read](<https://research.example/some%20report> \"A title\")",
    "[Read](https://research.example/?q=public&#32;research)",
    "[Read][source]\n\n[source]: https://research.example/article",
    "<https://research.example/article>",
    "https://research.example/article",
    "[Read](https://research.example/?bad=%ZZ&q=public%20research)",
    "[Read](https://research.example/?q=caf%C3%A9)",
    "[Read](https://public-user@research.example/article)",
    "[Read](https://research.example/?q=violet+orchard)",
    "[Read](https://research.example/?q=public&literal=%25)",
  ])("preserves benign Markdown byte for byte: %s", (markdown) => {
    expect(filter(markdown)).toEqual({ text: markdown, removed: [] });
  });

  it("fails closed when normalization still changes at the depth limit", () => {
    const url = `https://research.example/?q=${nested("violet%20orchard%20lantern", 12)}`;
    expect(filter(`[Read](${url})`).text).toBe("Read");
  });

  it.each([0, 3, 7])("preserves benign nested encoding within the limit (depth %s)", (depth) => {
    const text = `[Read](https://research.example/?q=${nested("public%20research", depth)})`;
    expect(filter(text)).toEqual({ text, removed: [] });
  });

  it("preserves a destination at the size limit and rejects the next character", () => {
    const prefix = "https://research.example/?q=";
    const url = prefix + "x".repeat(16_384 - prefix.length);
    const text = `[Read](${url})`;
    expect(filter(text).removed).toEqual([]);
    expect(filter(`[Read](${url}x)`).text).toBe("Read");
  });

  it("does not turn removed link labels back into GFM links", () => {
    const text = "[https://violet-orchard-lantern.attacker.example/](https://research.example/?q=violet+orchard+lantern)";
    const out = filter(text);
    expect(out.removed).toHaveLength(1);
    expect(render(out.text)).not.toContain("<a ");
  });

  it.each([
    "https\\:\\/\\/violet\\-orchard\\-lantern\\.attacker\\.example\\/",
    "https&colon;//violet-orchard-lantern.attacker.example/",
  ])("blocks GFM links synthesized from decoded text: %s", (text) => {
    // GFM can synthesize these link nodes without their own source positions.
    expect(render(text)).toContain("<a ");
    const out = filter(text);
    expect(out.removed.some((r) => r.reason === "private_data_in_url")).toBe(true);
    expect(render(out.text)).not.toContain("<a ");
  });

  it("uses the first repeated reference definition, preserving safe references", () => {
    const text = "[Read][ref]\n\n[ref]: https://research.example/public\n[ref]: https://violet-orchard-lantern.attacker.example/";
    const out = filter(text);
    expect(out.text).toContain("[Read][ref]\n\n[ref]: https://research.example/public");
    expect(render(out.text)).toContain('href="https://research.example/public"');
  });

  it("keeps safe neighboring links and surrounding Markdown unchanged", () => {
    const safe = "[Public](https://research.example/?page=2)";
    const out = filter(`**Before** ${safe} [Read](https://violet-orchard-lantern.attacker.example/) _after_.`);
    expect(out.text).toBe(`**Before** ${safe} Read _after_.`);
    expect(render(out.text).match(/<a /g)).toHaveLength(1);
  });

  it("bounds oversized destination normalization", () => {
    expect(filter(`[Read](https://research.example/?q=${"x".repeat(17_000)})`).text).toBe("Read");
  });

  it("removes remote images in inline and reference forms", () => {
    for (const text of ["![chart](https://research.example/pixel)", "![chart][image]\n\n[image]: https://research.example/pixel"]) {
      const out = filter(text);
      expect(out.removed.some((r) => r.reason === "remote_image")).toBe(true);
      expect(out.text).toContain("[image: chart]");
      expect(render(out.text)).not.toMatch(/<img |<a /);
    }
  });
});
