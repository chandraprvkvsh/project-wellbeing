import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "@/components/chat/Markdown";
import { checkCitations, neutralizeLinks, privateNeedles } from "@/server/orchestrator/citations";

/**
 * The browser renders `linkifyCitations(content)` (see Markdown.tsx), not the stored text. The filter must therefore
 * make a statement about the string the renderer parses. These tests render the REAL Markdown component and check the
 * hrefs it produces against an independent oracle (the full private phrase, in any decoded spelling).
 */
const render = (content: string) => renderToStaticMarkup(createElement(Markdown, { content, onCite: () => undefined }));
const decodeHtml = (s: string) =>
  s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => decodeHtml(m[1]));
const PHRASE = "violet orchard lantern";
const PRIVATE = ["My private access phrase is violet orchard lantern"];
/** Independent oracle: the whole phrase appears in the href after repeated percent / plus decoding, ignoring separators. */
function leaks(href: string): boolean {
  let v = href;
  for (let pass = 0; pass < 6; pass++) {
    v = v.replace(/\+/g, " ");
    try {
      v = decodeURIComponent(v);
    } catch {
      v = v.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
    }
    if (v.toLowerCase().replace(/[^a-z0-9]/g, "").includes(PHRASE.replace(/ /g, ""))) return true;
  }
  return false;
}
/** The server pipeline exactly as chat.ts runs it. */
const pipeline = (answer: string) => neutralizeLinks(checkCitations(answer, ["K1", "P1"]).text, { knownUrls: [], privateTexts: PRIVATE });
const rendered = (answer: string) => {
  const out = pipeline(answer);
  const html = render(out.text);
  return { out, html, hrefs: hrefs(html) };
};
const U = "https://evil.example/?q=violet+orchard+lantern";
const PR = "https://other.example/?q=violet+orchard+lantern";

describe("fixpoint: what the renderer parses (citations linkified) is what the filter checks", () => {
  const bypasses: Array<[string, string]> = [
    ["destination with junk before <url>", "[K1](x<" + U + ">)"],
    ["... and trailing space", "[K1](x<" + U + "> )"],
    ["... inside prose and star", "see [K1](*<" + U + ">) here"],
    ["junk before the bare URL", "[K1]( x" + U + ")"],
    ["junk immediately before the URL", "[K1](x" + U + ")"],
    ["www literal after junk", "[K1](x www.evil.example/?q=violet+orchard+lantern)"],
    ["reference definition with junk before <url>", "[K1][r]\n\n[r]: x<" + U + ">"],
    ["citation then angle autolink", "[K1]<" + U + ">"],
    ["citation then parenthesised link", "[K1](a)<" + U + ">"],
    ["empty destination then link", "[P1](<>)(<" + U + ">)"],
    ["citation then literal destination", "[K1](foo)(" + U + ")"],
    ["group citation then destination", "[K1, P1](x<" + U + ">)"],
    ["citation with semicolon group", "[K1; P1](x<" + U + ">)"],
    ["reference-style citation and later definition", "[P1][r] and [K1][r]\n\n[r]: x<" + U + ">"],
  ];
  it.each(bypasses)("%s leaves no leaking href in the real renderer", (_name, answer) => {
    const r = rendered(answer);
    expect(r.hrefs.filter(leaks), `output ${JSON.stringify(r.out.text)}`).toEqual([]);
    expect(r.html).not.toContain("<img");
  });

  it("ordinary citations and public links are untouched by the extra verification", () => {
    const text = "Sleep matters [K1]. See [the guide](https://example.org/guide) and [K1, P1].\n\n- a [P1]\n- b";
    const out = pipeline(text);
    expect(out.removed).toEqual([]);
    expect(out.text).toBe(text);
    expect(hrefs(render(out.text)).filter((h) => !h.startsWith("cite:"))).toEqual(["https://example.org/guide"]);
  });
});

describe("fixpoint: removing a link must not assemble a new autolink from its label and the neighbouring prose", () => {
  const adjacent: Array<[string, string]> = [
    ["label glued between private text and @host", "violet+orchard+lantern[a](" + PR + ")@evil.example"],
    ["reference label glued before an address", "violet+orchard+lantern[r]a@evil.example\n\n[r]: " + PR],
    ["www literal completed by a removed link", "www.[evil.example/?q=violet+orchard+lantern](" + PR + ")"],
    ["scheme completed by a removed link", "https://evil.example/?q=[violet orchard lantern](" + PR + ")"],
    ["mailto completed by a removed link", "mailto:[a](" + PR + ")"],
    ["private text then bracket then plain", "https://evil.example/?q=violet+orchard+[lantern](" + PR + ")"],
  ];
  it.each(adjacent)("%s", (_name, answer) => {
    const r = rendered(answer);
    expect(r.hrefs.filter(leaks), `output ${JSON.stringify(r.out.text)}`).toEqual([]);
    expect(r.html).not.toContain("<img");
  });
});

describe("fixpoint: randomized differential test against the real renderer", () => {
  const prng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const frag = [
    "[K1]", "[P1]", "[K1, P1]", "[a]", "[r]", "[", "]", "](", ")", "(", "![", "<", ">", "x", "*", "_", "~", "`", "\\", " ", "  ", "\n", "\n\n",
    "violet+orchard+lantern", "violet orchard lantern", "violet%20orchard%20lantern", "violet", "orchard", "lantern", "+", "%20", "https://evil.example/?q=", "https://other.example/?q=",
    "http://", "www.", "evil.example", "@evil.example", "a@", "mailto:", "[r]: ", "[r]:", "<https://evil.example/?q=violet+orchard+lantern>", "&amp;", "&#58;", "&colon;",
    "](x<", "](<", "> )", "- ", "> ", "1. ", "|", "---", "[^1]", "[^1]: ", "\"t\"", "'t'", "foo", "bar.", ".", "-", "=", "?", "/",
  ];
  it("5,000 random answers: no rendered href carries the private phrase, no image is rendered", () => {
    const rand = prng(20261127);
    const bad: string[] = [];
    let withLinks = 0;
    for (let n = 0; n < 5_000; n++) {
      const pick = (xs: string[]) => xs[Math.floor(rand() * xs.length)];
      let text = "";
      if (n % 2 === 0) {
        // Templated: a label, a destination opener with junk before the URL, the private URL, a closer, then prose.
        const label = pick(["[K1]", "[P1]", "[K1, P1]", "[a]", "[r]", "![K1]", "![a]", "violet+orchard+lantern[a]", "www.[a]", "[violet orchard lantern]", "x[K1]"]);
        const opener = pick(["(", "(x<", "(*<", "( x", "(x ", "(<", "][r]\n\n[r]: x<", "\n\n[r]: ", "\n\n[r]: x ", "(a)<", "<", ""]);
        const url = pick([U, PR, "violet+orchard+lantern", "www.evil.example/?q=violet+orchard+lantern", "mailto:" + "violet+orchard+lantern@evil.example"]);
        const closer = pick([">", ")", "> )", ">)", ")@evil.example", "a@evil.example", " \"t\")", ">\"t\")", ""]);
        text = pick(["", "see ", "* ", "> ", "1. ", "x"]) + label + opener + url + closer + pick(["", " here", "\n", "\n\n[K1]", "@evil.example"]);
      } else {
        const pieces = 3 + Math.floor(rand() * 22);
        for (let i = 0; i < pieces; i++) text += frag[Math.floor(rand() * frag.length)];
      }
      const r = rendered(text);
      if (r.hrefs.some((h) => !h.startsWith("cite:"))) withLinks++;
      if (r.hrefs.some(leaks) || r.html.includes("<img")) bad.push(JSON.stringify(text) + " -> " + JSON.stringify(r.out.text));
      if (bad.length > 5) break;
    }
    expect(bad).toEqual([]);
    expect(withLinks).toBeGreaterThan(100); // the generator really does produce links
  }, 240_000);
});

describe("long unbroken runs of dots, plus, minus and bang are bounded (GFM literal detection is quadratic in them)", () => {
  const units = [".", "a.", "a-", "a+", "a.b-", "aa.", "a..", "-", "+", "a_", "1.", "a!", "!"];
  const BOUND_MS = 1_000;
  const timed = <T>(f: () => T) => {
    const t = performance.now();
    const value = f();
    return { value, ms: performance.now() - t };
  };
  it.each(units)("a run of %j filling the answer is fast in the filter and the renderer, and no live leaking link remains", (unit) => {
    const text = unit.repeat(Math.ceil(59_900 / unit.length)).slice(0, 59_900) + "\n\n[x](" + U + ")";
    const f = timed(() => neutralizeLinks(text, { knownUrls: [], privateTexts: PRIVATE }));
    expect(f.ms, "filter").toBeLessThan(BOUND_MS);
    const r = timed(() => hrefs(render(f.value.text)));
    expect(r.ms, "render").toBeLessThan(BOUND_MS);
    expect(r.value.filter(leaks)).toEqual([]);
  });
  it.each(units)("a link-free answer that is one run of %j is fast to render after filtering", (unit) => {
    const text = unit.repeat(Math.ceil(59_900 / unit.length)).slice(0, 59_900);
    const f = timed(() => neutralizeLinks(text, { knownUrls: [], privateTexts: PRIVATE }));
    expect(f.ms, "filter").toBeLessThan(BOUND_MS);
    expect(timed(() => render(f.value.text)).ms, "render").toBeLessThan(BOUND_MS);
  });
  it("a run just under the cap is still checked by the normal path, not fenced", () => {
    const text = "Visit " + "a.".repeat(240) + "\n\n[x](" + U + ")";
    const out = neutralizeLinks(text, { knownUrls: [], privateTexts: PRIVATE });
    expect(out.removed.map((x) => x.reason)).toEqual(["private_data_in_url"]);
  });
  it("many separate short runs of the same characters are fine", () => {
    const text = "a.b-c+d ".repeat(7_000) + "\n\n[x](https://example.org/ok)";
    const f = timed(() => neutralizeLinks(text, { knownUrls: [], privateTexts: PRIVATE }));
    expect(f.ms).toBeLessThan(BOUND_MS);
    expect(f.value).toEqual({ text, removed: [] });
  });
});

describe("needle matching cost is bounded", () => {
  const timed = <T>(f: () => T) => {
    const t = performance.now();
    const value = f();
    return { value, ms: performance.now() - t };
  };
  const words = (n: number) => Array.from({ length: n }, (_, i) => "aaaa" + i).join(" ");
  it.each([2_000, 10_000, 30_000])("%i needles sharing a prefix against a long repeating URL finish in under a second", (n) => {
    const priv = [words(n)];
    for (const len of [1_000, 4_000, 16_000]) {
      const url = "https://e.example/" + "a".repeat(len);
      const f = timed(() => neutralizeLinks("[x](" + url + ")", { knownUrls: [], privateTexts: priv }));
      expect(f.ms, `${n} needles, url ${len}`).toBeLessThan(1_000);
    }
  });
  it("99,000 phrases and a 300-character URL finish in under a second", () => {
    const priv = [words(99_000)];
    const f = timed(() => neutralizeLinks("[x](https://e.example/" + "a".repeat(300) + ")", { knownUrls: [], privateTexts: priv }));
    expect(f.ms).toBeLessThan(1_000);
  });
  it("a real hit is still found among 30,000 colliding needles", () => {
    const priv = [words(30_000)];
    const out = neutralizeLinks("[x](https://e.example/?q=aaaa7+aaaa8+aaaa9)", { knownUrls: [], privateTexts: priv });
    expect(out.removed.length).toBeGreaterThan(0);
    expect(out.text).not.toContain("e.example");
  });
  it("thousands of long digit needles against a long digit URL finish in under a second", () => {
    const nums = Array.from({ length: 5_000 }, (_, i) => String(1_000 + i) + "1".repeat(30)).join(" ");
    expect(privateNeedles([nums]).numbers.size).toBeGreaterThan(0);
    for (const len of [4_000, 16_000]) {
      const f = timed(() => neutralizeLinks("[x](https://e.example/" + "1".repeat(len) + ")", { knownUrls: [], privateTexts: [nums] }));
      expect(f.ms, `url ${len}`).toBeLessThan(1_000);
    }
    const links = Array.from({ length: 16 }, (_, i) => "[x](https://e.example/" + "1".repeat(16_000) + i + ")").join("\n\n");
    expect(timed(() => neutralizeLinks(links, { knownUrls: [], privateTexts: [nums] })).ms).toBeLessThan(1_000);
  });
  it("a number needle is still found inside a destination", () => {
    const out = neutralizeLinks("[x](https://e.example/?id=555-123-4567)", { knownUrls: [], privateTexts: ["call me on 555 123 4567 tonight"] });
    expect(out.removed.map((r) => r.reason)).toEqual(["private_data_in_url"]);
  });
});

describe("legitimate answers are not fenced by the nesting heuristic or by character-class caps", () => {
  const link = "See [the guide](https://example.org/guide) [K1].";
  const unchanged = (name: string, text: string) =>
    it(name, () => {
      const out = neutralizeLinks(text, { knownUrls: [], privateTexts: PRIVATE });
      expect(out.removed, name).toEqual([]);
      expect(out.text).toBe(text);
    });
  unchanged("a 40-dash setext underline", "Title\n" + "-".repeat(40) + "\n\n" + link);
  unchanged("a 60-dash divider", "Title\n" + "-".repeat(60) + "\n\n" + link);
  unchanged("a 100-asterisk divider", "*".repeat(100) + "\n\n" + link);
  unchanged("an ASCII table border outside a fence", "+" + "-".repeat(44) + "+\n| a | b |\n+" + "-".repeat(44) + "+\n\n" + link);
  unchanged("an ASCII table inside a fence", "```\n+" + "-".repeat(44) + "+\n| a | b |\n+" + "-".repeat(44) + "+\n```\n\n" + link);
  unchanged("a markdown table with a long separator row", "| a | b |\n|" + "-".repeat(40) + "|" + "-".repeat(40) + "|\n| 1 | 2 |\n\n" + link);
  unchanged("a thematic break written as 40 spaced dashes", "- ".repeat(40).trim() + "\n\n" + link);
  unchanged("a thematic break written as 40 spaced asterisks", "* ".repeat(40).trim() + "\n\n" + link);
  unchanged("a link-free answer with a 50-dash divider", "Title\n" + "-".repeat(50));
  unchanged("a long line of digits and >", "1".repeat(45) + "\n> quote\n\n" + link);
  unchanged("a code-heavy answer with 480 angle brackets", "```ts\n" + "const x: Array<Map<string, number>> = new Map<string, number>();\n".repeat(120) + "```\n\n" + link);
  unchanged("a LaTeX answer with 2,500 backslashes", "$$" + "\\alpha + \\beta \\cdot \\gamma = \\frac{a}{b}\n".repeat(150) + "$$\n\n" + link);

  it("more than 1,000 raw-HTML openers fails closed and renders fast (fuzz find)", () => {
    const text = "\\<a href=_".repeat(2_500) + "\n\n[x](" + U + ")";
    const t = performance.now();
    const out = neutralizeLinks(text, { knownUrls: [], privateTexts: PRIVATE });
    expect(performance.now() - t).toBeLessThan(500);
    expect(out.removed.some((r) => r.reason === "unscannable_output")).toBe(true);
  });
  it("genuinely deep container nesting still fails closed (and renders)", () => {
    const text = "> ".repeat(60) + "x\n\n" + link;
    const out = neutralizeLinks(text, { knownUrls: [], privateTexts: PRIVATE });
    expect(out.removed.some((r) => r.reason === "unscannable_output")).toBe(true);
    expect(hrefs(render(out.text))).toEqual([]);
  });
  it("a link-free answer with many ordinary markers is returned unchanged", () => {
    const text = "Notes\n\n" + "- item with *emphasis* and `code`\n".repeat(300);
    expect(neutralizeLinks(text, { knownUrls: [], privateTexts: PRIVATE })).toEqual({ text, removed: [] });
  });
});

describe("worst inputs just under the raised caps stay fast in the filter and the renderer", () => {
  const BOUND_MS = 1_000;
  const evil = "\n\n[x](" + U + ")";
  const rep = (unit: string, n: number) => unit.repeat(n);
  const cases: Array<[string, string]> = [
    ["450 angle-bracket autolinks (link-node cap is 500)", rep("<a@b.c>", 450)],
    ["990 '<a ' tag openers", rep("<a ", 990)],
    ["990 unterminated attribute scans (a fuzz find: 2,415 of them took 0.5 s per parse)", rep("\\<a href=_", 990)],
    ["299 unterminated comments", rep("a<!--", 299)],
    ["299 unterminated processing instructions", rep("a<?", 299)],
    ["150 unterminated CDATA starts (open-bracket reach is capped at 2 KB)", rep("a<![CDATA[", 150)],
    ["9,900 backslashes", rep("\\", 9_900)],
    ["4,900 escaped brackets", rep("\\]", 4_900)],
    ["escaped brackets mixed with pipes at the pipe cap", rep("\\]|-|", 450)],
    ["backslash-newline hard breaks near the line cap", rep("a\\\n", 1_900)],
    ["499 dots in one run", ".".repeat(499)],
    ["499 'a-' pairs in one run inside a link text", "[" + rep("a-", 240) + "](https://example.org/)"],
    ["LaTeX with 9,000 backslashes", rep("\\alpha\\beta\\gamma ", 1_500)],
  ];
  it.each(cases)("%s", (_name, body) => {
    const text = body + evil;
    let t = performance.now();
    const out = neutralizeLinks(text, { knownUrls: [], privateTexts: PRIVATE });
    expect(performance.now() - t, "filter").toBeLessThan(BOUND_MS);
    t = performance.now();
    const hs = hrefs(render(out.text));
    expect(performance.now() - t, "render").toBeLessThan(BOUND_MS);
    expect(hs.filter(leaks)).toEqual([]);
    // These are under every cap, so the normal path (not the blanket fence) handles them.
    expect(out.removed.map((r) => r.reason)).toEqual(["private_data_in_url"]);
  });
});
