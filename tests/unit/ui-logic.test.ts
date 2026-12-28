import { describe, expect, it } from "vitest";
import { findConflicts, extractQuantities } from "@/lib/conflicts";
import { draftKey, loadDraft, pruneDrafts, saveDraft, clearDraft, type KV } from "@/lib/drafts";
import { explainOpenAIError } from "@/lib/openai-errors";
import { researchStepFromSummary } from "@/lib/research-steps";
import { completeness, parseTopic, topicNoun, topicNudge, topicPrompt } from "@/lib/context-topics";
import { distanceFromBottom, showJumpPill, updateStick } from "@/lib/scroll";
import { gettingStarted, suggestPrompts } from "@/lib/suggestions";

function memStore(): KV & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k), key: (i) => [...data.keys()][i] ?? null, get length() { return data.size; } };
}

describe("suggestions", () => {
  const base = { contextFilled: 0, memories: 0, knowledgeChunks: 0, messages: 0, webEnabled: true };
  it("leads with building context when nothing is known yet", () => {
    const s = suggestPrompts(base);
    expect(s[0]).toMatchObject({ kind: "action", href: "/context/build" });
    expect(s.length).toBeLessThanOrEqual(6);
  });
  it("does not suggest knowledge questions when the library is empty, nor web ones when web is off", () => {
    const s = suggestPrompts({ ...base, webEnabled: false });
    expect(s.some((x) => /planning|habits/i.test(x.text))).toBe(false);
    expect(s.some((x) => /changed recently/i.test(x.text))).toBe(false);
  });
  it("uses personal prompts once context exists", () => {
    const s = suggestPrompts({ ...base, contextFilled: 3, memories: 2, knowledgeChunks: 100 });
    expect(s[0].text).toBe("What should I focus on this week?");
    expect(s.some((x) => x.kind === "action")).toBe(false);
    expect(s.some((x) => /remember about me/i.test(x.text))).toBe(true);
  });
  it("builds the getting-started checklist", () => {
    const items = gettingStarted({ keyConfigured: true, contextFilled: 0, knowledgeChunks: 10, messages: 0 });
    expect(items.map((i) => i.done)).toEqual([true, false, false]);
    expect(items.every((i) => i.href !== "/knowledge")).toBe(true);
  });
});

describe("conflict hints", () => {
  it("extracts quantities incl. number words, currency and percent", () => {
    expect(extractQuantities("I have 10 months of savings")).toEqual([{ value: 10, unit: "month" }]);
    expect(extractQuantities("about seven months of savings")).toEqual([{ value: 7, unit: "month" }]);
    expect(extractQuantities("I earn $20k and save 15%")).toEqual([{ value: 20000, unit: "currency" }, { value: 15, unit: "percent" }]);
  });
  it("flags the same quantity stated differently about the same topic", () => {
    const c = findConflicts([
      { id: "1", content: "User has 10 months of savings." },
      { id: "2", content: "User has seven months of savings set aside." },
      { id: "3", content: "User prefers deep work in the mornings." },
    ]);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ unit: "month", valueA: 10, valueB: 7 });
  });
  it("does not flag unrelated quantities, different units, or ranges", () => {
    expect(findConflicts([{ id: "1", content: "User wakes at 6 am" }, { id: "2", content: "Weekly meeting at 9 am with the board" }])).toHaveLength(0);
    expect(findConflicts([{ id: "1", content: "User has 2 dogs" }, { id: "2", content: "User has 3 cats" }])).toHaveLength(0);
    expect(findConflicts([{ id: "1", content: "Savings last 7 months or 10 months depending on the monthly budget" }, { id: "2", content: "Savings last 10 months with a tight budget" }])).toHaveLength(0);
  });
});

describe("scroll anchoring", () => {
  const m = (scrollTop: number, scrollHeight = 2000, clientHeight = 600) => ({ scrollTop, scrollHeight, clientHeight });
  it("sticks near the bottom, releases when the reader scrolls up, re-engages at the bottom", () => {
    let st = { stick: true, lastTop: 1400 };
    st = updateStick(st, m(1400));
    expect(st.stick).toBe(true);
    st = updateStick(st, m(900)); // scrolled up
    expect(st.stick).toBe(false);
    st = updateStick(st, m(900)); // content growth doesn't re-stick
    expect(st.stick).toBe(false);
    st = updateStick(st, m(1390));
    expect(st.stick).toBe(true);
  });
  it("shows the jump pill only when well above the end", () => {
    expect(showJumpPill(m(0), false)).toBe(true);
    expect(showJumpPill(m(1300), false)).toBe(false);
    expect(showJumpPill(m(0), true)).toBe(false);
    expect(distanceFromBottom(m(1400))).toBe(0);
  });
});

describe("drafts", () => {
  it("saves, loads, clears per conversation and never stores blanks", () => {
    const s = memStore();
    saveDraft("abc", "hello", s);
    saveDraft(undefined, "new one", s);
    expect(loadDraft("abc", s)).toBe("hello");
    expect(loadDraft(null, s)).toBe("new one");
    saveDraft("abc", "   ", s);
    expect(loadDraft("abc", s)).toBe("");
    clearDraft(undefined, s);
    expect(loadDraft(undefined, s)).toBe("");
    expect(draftKey("x")).toBe("pw.draft.x");
  });
  it("prunes drafts older than 30 days and survives broken storage", () => {
    const s = memStore();
    saveDraft("old", "x", s, Date.now() - 40 * 24 * 3600 * 1000);
    saveDraft("fresh", "y", s);
    s.data.set("pw.draft.corrupt", "{not json");
    expect(pruneDrafts(s)).toBe(2);
    expect(loadDraft("fresh", s)).toBe("y");
    const broken: KV = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } };
    expect(loadDraft("a", broken)).toBe("");
    expect(() => saveDraft("a", "x", broken)).not.toThrow();
  });
});

describe("research stepper + openai errors", () => {
  it("maps progress lines to steps", () => {
    expect(researchStepFromSummary("Planning searches…")).toBe(0);
    expect(researchStepFromSummary("Searching 4 angles in parallel…")).toBe(1);
    expect(researchStepFromSummary("Cross-checking 119 sources…")).toBe(2);
    expect(researchStepFromSummary("Checking for gaps…")).toBe(3);
    expect(researchStepFromSummary("Following up on 2 gaps…")).toBe(3);
    expect(researchStepFromSummary("14 claim(s) from 6 source(s)")).toBe(-1);
    expect(researchStepFromSummary(undefined)).toBe(-1);
  });
  it("explains OpenAI failures in plain language", () => {
    expect(explainOpenAIError({ status: 401 }).reason).toBe("invalid_key");
    expect(explainOpenAIError({ status: 429, code: "insufficient_quota", message: "You exceeded your current quota" }).reason).toBe("no_quota");
    expect(explainOpenAIError({ status: 429 }).reason).toBe("rate_limited");
    expect(explainOpenAIError({ status: 404 }).reason).toBe("model_not_found");
    expect(explainOpenAIError({ message: "fetch failed", cause: { code: "ENOTFOUND" } }).reason).toBe("network");
    expect(explainOpenAIError({ status: 500 }).reason).toBe("unknown");
    expect(explainOpenAIError(undefined).reason).toBe("unknown");
  });
});

describe("context topics", () => {
  it("measures completeness from real content only", () => {
    expect(completeness("# Career\n\n<!-- Describe your work here -->\n")).toBe(0);
    expect(completeness("# Career\n" + "word ".repeat(75))).toBeCloseTo(0.5, 1);
    expect(completeness("# Career\n" + "word ".repeat(400))).toBe(1);
    expect(completeness("")).toBe(0);
  });
  it("builds inviting prompts and validates the topic param", () => {
    expect(topicPrompt("career")).toBe("What would you like me to know about your career?");
    expect(topicPrompt("decision-principles")).toBe("What would you like me to know about your decision principles?");
    expect(topicPrompt("about-me")).toBe("What would you like me to know about yourself?");
    expect(topicNoun("about-me")).toBe("yourself");
    expect(topicNoun("health")).toBe("your health");
    expect(topicNudge("finances")).toMatch(/money/);
    expect(parseTopic("health")).toBe("health");
    expect(parseTopic("../etc/passwd")).toBeNull();
    expect(parseTopic(null)).toBeNull();
  });
});

describe("client message ids", () => {
  it("reuses the id when the same text is retried after a failed send, and makes a fresh one otherwise", async () => {
    const { newClientId, pickClientId } = await import("@/lib/ids");
    const a = newClientId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(newClientId()).not.toBe(a);
    expect(pickClientId({ text: "hello", id: "ID-1" }, "hello")).toBe("ID-1");
    expect(pickClientId({ text: "hello", id: "ID-1" }, "something else", () => "ID-2")).toBe("ID-2");
    expect(pickClientId(null, "hello", () => "ID-3")).toBe("ID-3");
  });
});
