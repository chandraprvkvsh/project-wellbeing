import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "@/components/chat/Markdown";
import { neutralizeLinks } from "@/server/orchestrator/citations";

/**
 * Regression tests for parser work bounds. The Markdown parser (server filter and browser renderer alike) is
 * superlinear on some inputs that fit inside a 60 KB answer, so the filter's caps must bound the parser's work, not just
 * the answer's length. Every pathological input must (a) pass through neutralizeLinks in well under a second,
 * (b) fail closed (inert fenced text, no live link), and (c) render in well under a second afterwards.
 */
const render = (content: string) => renderToStaticMarkup(createElement(Markdown, { content, onCite: () => undefined }));
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
const PHRASE = ["My private access phrase is violet orchard lantern"];
const BOUND_MS = 1000;
// Pathological inputs fail closed after a linear scan; this is the budget for scan + render of the fenced result.
const evil = "\n\n[x](https://evil.example/?q=violet+orchard+lantern)";
const timed = <T>(f: () => T): { value: T; ms: number } => {
  const t = performance.now();
  const value = f();
  return { value, ms: performance.now() - t };
};
const run = (text: string) => neutralizeLinks(text, { knownUrls: [], privateTexts: PHRASE });
const MAX = 59_000;

const rep = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length));

const pathological: Array<[string, string]> = [
  // The reviewer's measured cases (13 s, 5.5 s / 67 s, 11 s, 11.6 s, ~15 s).
  ["59k chars '[' + 'a ' * n + '](url)'", "[" + rep("a ", MAX) + "](https://e.example/)" + evil],
  ["20k lines of multiline reference label", "[" + rep("a\n", 40_000) + "]: x" + evil],
  ["59k chars multiline reference label", "[" + rep("a\n", MAX) + "]: x" + evil],
  ["repeated nested list '- a / - b'", rep("- a\n  - b\n", MAX) + evil],
  ["single-line long definition label", "[" + "a".repeat(MAX) + "]: x" + evil],
  ["single-line long spaced definition label", "[" + rep("a ", MAX) + "]: https://e.example/" + evil],
  ["long shortcut reference label", "[" + rep("a ", MAX) + "]" + evil],
  ["long full reference label", "[x][" + rep("a ", MAX / 2) + "]\n\n[" + rep("a ", MAX / 2 - 100) + "]: https://e.example/" + evil],
  ["long collapsed reference text", "[" + rep("a ", MAX) + "][]" + evil],
  // Variants.
  ["CRLF multiline label", "[" + rep("a\r\n", MAX) + "]: x" + evil],
  ["CR-only multiline label", "[" + rep("a\r", MAX) + "]: x" + evil],
  ["tab-separated link text", "[" + rep("a\t", MAX) + "](https://e.example/)" + evil],
  ["CRLF nested list", rep("- a\r\n  - b\r\n", MAX) + evil],
  ["tab-indented nested list", rep("- a\n\t- b\n", MAX) + evil],
  ["ordered nested list", rep("1. a\n   1. b\n", MAX) + evil],
  ["list of bare markers", rep("-\n", MAX) + evil],
  ["many short lines", rep("a\n", MAX) + evil],
  ["many blank-separated paragraphs", rep("a\n\n", MAX) + evil],
  ["nested emphasis inside long brackets", "[" + rep("*a* ", MAX) + "](https://e.example/)" + evil],
  ["nested brackets with long interior", "[".repeat(900) + rep("a ", MAX - 2_000) + "]".repeat(900) + evil],
  ["long image alt text", "![" + rep("a ", MAX) + "](https://e.example/p.png)" + evil],
  ["long image alt text without spaces", "![" + "a".repeat(MAX) + "](https://e.example/p.png)" + evil],
  ["long image reference label", "![" + rep("a ", MAX) + "][r]\n\n[r]: https://e.example/p.png" + evil],
  ["deepening nested list", Array.from({ length: 240 }, (_, i) => " ".repeat(2 * i) + "- a").join("\n") + evil],
  ["deepening nested ordered list", Array.from({ length: 150 }, (_, i) => " ".repeat(3 * i) + "1. a").join("\n") + evil],
  ["deepening nested list with tabs", Array.from({ length: 200 }, (_, i) => "\t".repeat(i) + "- a").join("\n") + evil],
  ["deepening nested list inside a block quote", Array.from({ length: 240 }, (_, i) => "> " + " ".repeat(2 * i) + "- a").join("\n") + evil],
  ["thousands of '@' (e-mail literal scan)", rep("]a@b.c", 40_000) + evil],
  ["list markers stacked on every line (38 per line)", rep("- ".repeat(38) + "x\n", 700 * 80) + evil],
  ["9 chained containers per line", rep("- ".repeat(9) + "x\n", 1_500 * 28) + evil],
  ["chained containers on every line, beyond the total cap", rep("- - - - x\n", 1_900 * 10) + evil],
  ["thousands of unmatched ']' between code spans", rep("`]", MAX) + evil],
  ["unmatched ']' after triple backticks", rep("```]", MAX) + evil],
  ["unmatched ']' after double backticks", rep("``]", MAX) + evil],
  ["unterminated HTML comments", rep("?<!--", MAX) + evil],
  ["unclosed bracket followed by long text", "[" + rep(" a", MAX) + evil],
  ["unclosed image with long escaped tail", "![" + rep("1)\\]", MAX) + evil],
  ["repeated footnote definitions", rep("[^1]: n\n+ ", MAX) + evil],
  ["backticks mixed with table pipes", rep("`|-|", MAX) + evil],
  ["escaped brackets mixed with table pipes", rep("\\]|-|", MAX) + evil],
  ["repeated www. literals", rep("www.\t", MAX) + evil],
  ["repeated http literals", rep(".http", MAX) + evil],
  ["thousands of bare '@'", rep("@a", 40_000) + evil],
  ["long footnote label", "[^" + rep("a ", MAX) + "]: x" + evil],
  ["long unmatched-bracket run followed by closers", rep("[a ", 20_000) + "]]]]" + evil],
];

describe("parser work bounds: superlinear inputs finish fast and fail closed", () => {
  it.each(pathological)("%s", (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(61_000);
    const f = timed(() => run(text));
    expect(f.ms, "neutralizeLinks").toBeLessThan(BOUND_MS);
    // Over a cap: all links removed, shown as inert fenced text.
    expect(f.value.removed.some((r) => r.reason === "unscannable_output")).toBe(true);
    expect(f.value.text).toMatch(/^\[Links in this answer were removed/);
    const r = timed(() => hrefs(render(f.value.text)));
    expect(r.ms, "render of fail-closed output").toBeLessThan(BOUND_MS);
    expect(r.value).toEqual([]);
  });
});


// Inputs the parser handles in linear time (no bracket span, line or list blow-up): they need not fail closed, but they
// must stay fast and must never leave a live link to the leaking destination, through the filter and the renderer.
const linear: Array<[string, string]> = [
  ["long autolink literal", "https://e.example/" + "a".repeat(MAX) + evil],
  ["long www autolink literal", "www." + rep("a.", MAX) + evil],
  ["long email literal", "a@" + rep("a.", MAX) + "com" + evil],
  ["long bracketed autolink", "<https://e.example/" + "a".repeat(MAX) + ">" + evil],
  ["long mailto autolink", "<mailto:" + rep("a.", MAX) + "@e.example>" + evil],
  ["long link destination", "[a](https://e.example/" + "a".repeat(MAX) + ")" + evil],
  ["long link title", "[a](https://e.example/ \"" + rep("t ", MAX) + "\")" + evil],
  ["long angle-bracket destination", "[a](<" + rep("a ", MAX) + ">)" + evil],
  ["long table row", "|" + rep("a|", MAX / 2) + "\n|" + rep("-|", MAX / 4) + evil],
];

describe("parser work bounds: linear-class inputs stay fast and leave no live leaking link", () => {
  it.each(linear)("%s", (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(61_000);
    const f = timed(() => run(text));
    expect(f.ms, "neutralizeLinks").toBeLessThan(BOUND_MS);
    const r = timed(() => hrefs(render(f.value.text)));
    expect(r.ms, "render").toBeLessThan(BOUND_MS);
    expect(r.value.filter((h) => /evil\.example/.test(h))).toEqual([]);
  });
});

describe("parser work bounds: inputs just under every cap stay fast and are still checked", () => {
  const under: Array<[string, string]> = [
    ["longest allowed bracket span", "[" + "a".repeat(1_500) + "](https://e.example/ok)" + evil],
    ["longest allowed definition label", "[" + "a ".repeat(700) + "]: https://e.example/ok\n\n[" + "a ".repeat(700) + "]" + evil],
    ["many lines near the cap", rep("a\n", 1_900) + evil],
    ["nested list near the cap", rep("- a\n  - b\n", 900) + evil],
    ["list nested about as deep as allowed", Array.from({ length: 24 }, (_, i) => " ".repeat(2 * i) + "- a").join("\n") + evil],
    ["list markers stacked on every line, near the cap", rep("- ".repeat(7) + "x\n", 200 * 16) + evil],
    ["block quote and list chain near the cap", rep("> - > - > - x\n", 200 * 14) + evil],
    ["a few hundred e-mail literals", rep("a@b.c ", 300 * 6) + evil],
    ["long but allowed autolink literal", "https://e.example/" + "a".repeat(1_500) + evil],
    ["long image alt near the cap", "![" + "a ".repeat(700) + "](https://e.example/p.png)" + evil],
  ];
  it.each(under)("%s", (_name, text) => {
    const f = timed(() => run(text));
    expect(f.ms).toBeLessThan(BOUND_MS);
    // The evil link is still found and neutralised by the normal path (not by blanket fail-closed) for these.
    expect(f.value.removed.some((r) => r.reason === "private_data_in_url" || r.reason === "remote_image")).toBe(true);
    expect(f.value.text).not.toMatch(/evil\.example/);
    const r = timed(() => render(f.value.text));
    expect(r.ms).toBeLessThan(BOUND_MS);
  });

  it("keeps an ordinary long answer with links, lists and a long link label untouched", () => {
    const para = "A reasonable sentence about habits and decisions, with a [source](https://example.org/habits) and more text. ";
    const label = "x ".repeat(120);
    const text = [
      ...Array.from({ length: 150 }, (_, i) => `${para}Line ${i}.`),
      "- first\n  - nested one\n  - nested two\n- second",
      `[${label}](https://example.org/long-label)`,
      "[ref]: https://example.org/ref",
    ].join("\n\n");
    const out = run(text);
    expect(out.removed).toEqual([]);
    expect(out.text).toBe(text);
  });
});

describe("parser work bounds: randomized markdown-ish inputs", () => {
  // Deterministic PRNG so a failure is reproducible.
  const prng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const fragments = [
    "[", "]", "](", ")", "![", "]: ", "[^", "][", "[]", "\n", "\r\n", "\r", "\t", " ", "  ", "    ",
    "- ", "* ", "+ ", "1. ", "> ", "#", "`", "```", "~~~", "~~", "*", "**", "_", "__", "|", "|-|", "<", ">", "<https://e.example/",
    "https://e.example/", "www.", "a@b.c", "mailto:", "xmpp:", "\\", "&amp;", "&#58;", "&#x41;", "a", "ab ", "word ", "https://", "http",
    ".", ":", "/", "<b>", "</b>", "<!--", "-->", "<a href=", "{", "}", "'", "\"", "=", "!", "?", "\\*", "\\]", "[x]: u\n", "[^1]: n\n",
    "[^1]", "\n---\n", "===\n", "***\n", "    code\n", "~", "^", "$", "$$", "%", "Setext\n", "-\n", "+\n", "1)", "10. ", "a\n", "a ",
    "- a\n  - b\n", "[a ", "a](u)", "\n\n", "\n- ", "\n  - ", "\n> ",
  ];

  it("400 random inputs under 60k chars each stay under the time bound", () => {
    const rand = prng(20261126);
    const worst = { ms: 0, label: "" };
    for (let n = 0; n < 400; n++) {
      // Mix of: random pieces, one short piece repeated (the pathological shape), a few pieces repeated, a repeated
      // piece with a long prefix, and runs of 1-40 repeats of a few pieces.
      const mode = n % 5;
      const pick = () => fragments[Math.floor(rand() * fragments.length)];
      let text = "";
      const target = 200 + Math.floor(rand() * 58_000);
      if (mode === 0) while (text.length < target) text += pick();
      else if (mode === 1) text = rep(pick() + pick(), target);
      else if (mode === 2) {
        const a = pick() + pick() + pick();
        const b = pick() + pick();
        while (text.length < target) text += a + (rand() < 0.5 ? b : "");
      } else if (mode === 3) text = pick() + rep(pick() + pick(), target) + pick() + pick();
      else {
        const parts = [pick() + pick(), pick() + pick() + pick(), pick()];
        while (text.length < target) text += parts[Math.floor(rand() * 3)].repeat(1 + Math.floor(rand() * 40));
      }
      text = text.slice(0, 59_900) + evil;
      const f = timed(() => run(text));
      if (f.ms > worst.ms) Object.assign(worst, { ms: f.ms, label: `#${n} mode ${mode} len ${text.length}` });
      expect(f.ms, `neutralizeLinks input #${n} (mode ${mode}, ${text.length} chars): ${JSON.stringify(text.slice(0, 60))}`).toBeLessThan(BOUND_MS);
      if (n % 8 === 0) {
        const r = timed(() => hrefs(render(f.value.text)));
        expect(r.ms, `render of output #${n}`).toBeLessThan(BOUND_MS);
        expect(r.value.filter((h) => /evil\.example/.test(h))).toEqual([]);
      }
    }
    expect(worst.ms).toBeLessThan(BOUND_MS);
  }, 240_000);
});

describe("private-context overflow does not block answers that contain no links", () => {
  const huge = ["x".repeat(4_000_001)]; // exceeds the private-context cap: needle set is incomplete
  it("returns a link-free answer unchanged", () => {
    const text = "Plain advice: sleep, move, talk to a friend. See [K1] and `code`.\n\n- a\n- b";
    const out = neutralizeLinks(text, { knownUrls: [], privateTexts: huge });
    expect(out).toEqual({ text, removed: [] });
  });
  it("still fails closed when the answer has a link, image or definition", () => {
    for (const text of ["See [a](https://example.org/x)", "![i](https://example.org/i.png)", "[d]: https://example.org/d", "https://example.org/bare", "<https://example.org/a>"]) {
      const out = neutralizeLinks(text, { knownUrls: [], privateTexts: huge });
      expect(out.removed.some((r) => r.reason === "unscannable_output"), text).toBe(true);
      expect(out.text, text).toMatch(/^\[Links in this answer were removed/);
    }
  });
  it("a normal-size private context never changes behaviour for link-free answers", () => {
    const text = "No links here.";
    expect(neutralizeLinks(text, { knownUrls: [], privateTexts: PHRASE })).toEqual({ text, removed: [] });
  });
});
