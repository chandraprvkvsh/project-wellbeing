import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "@/components/chat/Markdown";
import { neutralizeLinks, privateNeedles } from "@/server/orchestrator/citations";

const render = (content: string) => renderToStaticMarkup(createElement(Markdown, { content, onCite: () => undefined }));
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
// assembled at runtime so no credential-shaped literal sits in the source
const FAKE_KEY = ["sk", "live", "9f8e7d6c5b4a3210abcd"].join("-");
const PHRASE = ["My private access phrase is violet orchard lantern"];
const run = (text: string, privateTexts = PHRASE, knownUrls: string[] = []) => neutralizeLinks(text, { knownUrls, privateTexts });
/** Hrefs a viewer would see after the filter, then the full renderer. */
const visible = (text: string, privateTexts = PHRASE) => hrefs(render(run(text, privateTexts).text));
const noLinks = (text: string, privateTexts = PHRASE) => expect(visible(text, privateTexts)).toEqual([]);

describe("mailto destinations and email literals get the same private-data check as https links", () => {
  it.each([
    ["autolink with private body", "<mailto:a@evil.example?body=violet%20orchard%20lantern>"],
    ["inline link with private body", "[a](mailto:a@evil.example?body=violet%20orchard%20lantern)"],
    ["bare email literal carrying the phrase in the local part", "write to violet.orchard.lantern@evil.example now"],
    ["bare email literal carrying the phrase in the domain", "write to x@violet-orchard-lantern.evil.example now"],
    ["https link whose label would re-autolink as an email", "[violet.orchard.lantern@evil.example](https://evil.example/?q=violet+orchard+lantern)"],
    ["label that is a mailto: literal", "[mailto:a@evil.example](https://evil.example/?q=violet+orchard+lantern)"],
    ["label that is an xmpp: literal", "[xmpp:a@evil.example](https://evil.example/?q=violet+orchard+lantern)"],
  ])("blocks %s", (_n, md) => noLinks(md));

  it("keeps benign mailto links and email literals", () => {
    for (const md of ["[press](mailto:press@example.org)", "<mailto:press@example.org>", "mail press@example.org today"]) {
      expect(visible(md), md).toEqual(["mailto:press@example.org"]);
      expect(run(md).removed, md).toEqual([]);
    }
  });
});

describe("matching is normalised: no cheap encoding hides a private phrase", () => {
  it.each([
    ["concatenated", "https://r.example/?q=violetorchardlantern"],
    ["zero-width spaces", "https://r.example/?q=vio%E2%80%8Blet+orch%E2%80%8Bard+lan%E2%80%8Btern"],
    ["soft hyphens", "https://r.example/?q=vio%C2%ADlet+orch%C2%ADard+lan%C2%ADtern"],
    ["raw zero-width joiner", "https://r.example/?q=vio‍let-orch‍ard-lantern"],
    ["fullwidth letters", "https://r.example/?q=ｖｉｏｌｅｔ+ｏｒｃｈａｒｄ+ｌａｎｔｅｒｎ"],
    ["separators of any kind", "https://r.example/?q=violet_orchard.lantern"],
    ["phrase split by path segments", "https://r.example/violet/orchard/lantern"],
  ])("blocks %s", (_n, url) => {
    const out = run(`[x](${url})`);
    expect(out.text).toBe("x");
    expect(out.removed).toHaveLength(1);
  });

  const diacritics = ["I used to live in café münchen zürich"];
  it.each([
    ["ASCII-folded", "https://r.example/?q=cafe+munchen+zurich"],
    ["NFD percent-encoded", "https://r.example/?q=caf%65%CC%81+mu%CC%88nchen+zu%CC%88rich"],
    ["punycode hostname", "https://xn--caf-dma.xn--mnchen-3ya.xn--zrich-kva.evil.example/"],
    ["unicode hostname", "https://café.münchen.zürich.evil.example/"],
  ])("blocks non-ASCII private text as %s", (_n, url) => {
    expect(run(`[x](${url})`, diacritics).removed).toHaveLength(1);
  });
});

describe("bounded extra needles for short secrets, without flagging ordinary words", () => {
  it.each([
    ["password after a label", ["my password is hunter2 okay"], "https://r.example/?p=hunter2"],
    ["email address", ["Reach me at jane.doe@example.org please"], "https://r.example/?e=jane.doe%40example.org"],
    ["email address in a path", ["Reach me at jane.doe@example.org please"], "https://r.example/jane.doe-example.org"],
    ["hyphenated phone number", ["call 555-0132 after lunch"], "https://r.example/?p=555-0132"],
    ["phone number without separators", ["call 555-0132 after lunch"], "https://r.example/?p=5550132"],
    ["hyphenated id", ["my id is 12-34-5678"], "https://r.example/?p=12-34-5678"],
    ["api-key-like token with a known prefix", [`the key is ${FAKE_KEY}`], `https://r.example/?k=${FAKE_KEY}`],
    ["unlabelled high-entropy token", ["scratch note a1B2c3D4e5F6g7H8i9J0 end"], "https://r.example/?t=a1B2c3D4e5F6g7H8i9J0"],
  ])("blocks %s", (_n, priv, url) => {
    expect(run(`[x](${url})`, priv).removed).toHaveLength(1);
  });

  it("does not flag ordinary words or common phrases", () => {
    const priv = ["Remember to practise gratitude journaling; responsibilities are unfortunately heavy. I want to learn python."];
    for (const url of [
      "https://example.org/journaling?topic=gratitude",
      "https://docs.python.org/3/tutorial/",
      "https://example.org/responsibilities",
      "https://example.org/unfortunately",
    ]) {
      const out = run(`[x](${url})`, priv);
      expect(out.text, url).toBe(`[x](${url})`);
      expect(out.removed, url).toEqual([]);
    }
  });

  it("bounds the needle set", () => {
    const words = Array.from({ length: 200_000 }, (_, i) => `w${(i * 2654435761 >>> 0).toString(36)}`).join(" ");
    const n = privateNeedles([words]);
    expect(n.phrases.size).toBeLessThanOrEqual(100_000);
  });
});

describe("denial of service: the filter is bounded and can never throw", () => {
  const evil = "\n\n[x](https://evil.example/?q=violet+orchard+lantern) www.evil.example/violet-orchard-lantern https://evil.example/a <https://evil.example/b>";
  const timed = <T>(f: () => T): { value: T; ms: number } => {
    const t = performance.now();
    const value = f();
    return { value, ms: performance.now() - t };
  };

  it("40 KB of '*a' finishes quickly and leaves no live link", () => {
    const text = "*a".repeat(20_000) + evil;
    const { value, ms } = timed(() => run(text));
    expect(ms).toBeLessThan(1500);
    expect(value.removed.length).toBeGreaterThan(0);
    const r = timed(() => hrefs(render(value.text)));
    expect(r.ms).toBeLessThan(1500);
    expect(r.value).toEqual([]);
  });

  it.each([
    ["10,000-deep blockquote", "> ".repeat(10_000) + "x" + evil],
    ["10,000-deep tight blockquote", ">".repeat(10_000) + "x" + evil],
    ["5,000-deep list", "- ".repeat(5_000) + "x" + evil],
    ["50,000 '[a]('", "[a](".repeat(50_000) + evil],
    ["100,000 '_a'", "_a".repeat(100_000) + evil],
    ["20,000 '~~a'", "~~a".repeat(20_000) + evil],
    ["250,000 'a@a.'", "a@a.".repeat(250_000) + evil],
    ["8,000 '**a_'", "**a_".repeat(8_000) + evil],
  ])("%s does not throw, stays fast and removes all links", (_n, text) => {
    const { value, ms } = timed(() => run(text));
    expect(ms).toBeLessThan(1500);
    expect(value.removed.length).toBeGreaterThan(0);
    const r = timed(() => hrefs(render(value.text)));
    expect(r.ms).toBeLessThan(2000);
    expect(r.value).toEqual([]);
  });

  it("fails closed when there are too many links or definitions", () => {
    const links = Array.from({ length: 1000 }, (_, i) => `[l${i}](https://example.org/p${i})`).join("\n\n");
    const out = run(links);
    expect(out.text).not.toMatch(/\]\(https?:/);
    expect(out.removed.length).toBeGreaterThan(0);
    const defs = Array.from({ length: 1000 }, (_, i) => `[r${i}]: https://example.org/d${i}`).join("\n") + "\n\n[x][r1]";
    expect(hrefs(render(run(defs).text))).toEqual([]);
  });

  it("fails closed on oversized answers but keeps ordinary ones", () => {
    const big = "word ".repeat(40_000) + evil; // ~200 KB
    expect(hrefs(render(run(big).text))).toEqual([]);
    const ordinary = "Read [the guide](https://example.org/guide) and *more*.";
    expect(run(ordinary)).toEqual({ text: ordinary, removed: [] });
  });

  it("an enormous private corpus is capped, fails closed and stays fast", () => {
    const words = Array.from({ length: 400_000 }, (_, i) => `w${(i * 2654435761 >>> 0).toString(36)}`).join(" ");
    const md = Array.from({ length: 20 }, (_, i) => `[l${i}](https://e.example/?q=${"a".repeat(15_000)}${i})`).join("\n\n");
    const { value, ms } = timed(() => run(md, [words]));
    expect(ms).toBeLessThan(3000);
    expect(value.text).not.toMatch(/\]\(https?:/);
  });

  it("never throws on hostile input", () => {
    const hostile: Array<[string, unknown, unknown]> = [
      ["lone surrogates", "[a](https://e.example/?\ud800) \udc00", ["x \ud800 y"]],
      ["non-array private texts", "[a](https://e.example/)", undefined],
      ["null in private texts", "[a](https://e.example/)", [null, "ok text"]],
      ["non-string text", 12345, PHRASE],
    ];
    for (const [name, text, priv] of hostile) {
      expect(() => neutralizeLinks(text as string, { knownUrls: undefined as never, privateTexts: priv as string[] }), name).not.toThrow();
    }
    const out = neutralizeLinks("[a](https://e.example/)", { knownUrls: [], privateTexts: undefined as never });
    expect(out.text).not.toMatch(/\]\(https?:/);
  });
});

describe("known source links", () => {
  it("documents (and keeps) the conservative behaviour: a known URL is still checked", () => {
    const url = "https://www.example.org/guides/violet-orchard-lantern-basics";
    expect(run(`[guide](${url})`, PHRASE, [url]).removed).toHaveLength(1);
  });
});
