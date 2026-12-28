import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { parse } from "yaml";
import { afterEach } from "vitest";
import { resetEnvCache } from "@/server/config";
import { playbooksEnabled, selectSkills, skillInstructions } from "@/server/skills";

const root = path.resolve(__dirname, "..", "..", "skills");
async function skillDirs() {
  return (await fs.readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
}

// First-person voice, or content that ties a skill to one person, belief system or routine, does not belong in a general skill.
const PERSONAL = [
  /\b(I|I'm|I've|I'd|I'll)\b/,
  /\b(my|me|mine|myself|our|ours|we)\b/i,
  /\b(stoic\w*|buddh\w*|gita|marcus aurelius|seneca|epictetus|nietzsche|meditat\w*|prayer|astrolog\w*)\b/i,
  /\b(reading list|morning routine|my founder|the owner)\b/i,
];
// Skills must not make diagnosis or professional-advice claims.
const OVERCLAIM = /\b(I diagnose|you have (depression|anxiety|adhd)|guaranteed returns?|you should stop (taking|your) medication)\b/i;

it("every skill folder has the structure the loader expects", async () => {
  const dirs = await skillDirs();
  expect(dirs).toEqual(expect.arrayContaining(["advice-review", "habits-and-recovery", "health", "life-planning", "money-decisions", "relationships", "work-decisions", "research-and-verify-a-claim"]));
  for (const name of dirs) {
    const text = await fs.readFile(path.join(root, name, "SKILL.md"), "utf8");
    const m = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]+)$/);
    expect(m, name).not.toBeNull();
    const meta = parse(m![1]);
    expect(meta.name, name).toBe(name);
    expect(typeof meta.description, name).toBe("string");
    expect(meta.description.length, name).toBeGreaterThan(20);
    expect(m![2].trim().startsWith("# "), name).toBe(true);
    expect(m![2].trim().length, name).toBeGreaterThan(300);
  }
});

it("skills are general: no first-person voice and nothing personal, owner-specific or belief-specific", async () => {
  for (const name of await skillDirs()) {
    const text = await fs.readFile(path.join(root, name, "SKILL.md"), "utf8");
    for (const re of PERSONAL) expect(text, `${name} matches ${re}`).not.toMatch(re);
    expect(text, name).not.toMatch(OVERCLAIM);
  }
  const readme = await fs.readFile(path.join(root, "README.md"), "utf8");
  expect(readme).not.toMatch(/\b(I|my)\b/);
});

it("health-related skills tell the model not to diagnose and to point to professionals", async () => {
  for (const name of ["health", "habits-and-recovery"]) {
    const text = await fs.readFile(path.join(root, name, "SKILL.md"), "utf8");
    expect(text, name).toMatch(/diagnos/i);
    expect(text, name).toMatch(/professional|emergency/i);
  }
  expect(await fs.readFile(path.join(root, "money-decisions", "SKILL.md"), "utf8")).toMatch(/qualified professional/i);
});

it("the router selects only existing skills, and factual questions get the research skill", async () => {
  const dirs = new Set(await skillDirs());
  const samples: Array<{ domains: any[]; intent: any }> = [
    { domains: [], intent: "factual" }, { domains: ["finance", "career", "health", "relationships", "habits"], intent: "decision" },
    { domains: ["learning"], intent: "learning" }, { domains: [], intent: "emotional_support" }, { domains: [], intent: "smalltalk" },
  ];
  for (const s of samples) for (const n of selectSkills(s)) expect(dirs.has(n), n).toBe(true);
  expect(selectSkills({ domains: [], intent: "factual" })).toContain("research-and-verify-a-claim");
  expect(selectSkills({ domains: [], intent: "smalltalk" })).toEqual(["life-planning"]);
  const body = await skillInstructions({ domains: [], intent: "factual" });
  expect(body).toContain("# Research and verify a claim");
  expect(body).not.toMatch(/^---$/m);
});

afterEach(() => { vi.unstubAllEnvs(); resetEnvCache(); });

it("every skill has a playbook that follows the same rules as the skill itself", async () => {
  for (const name of await skillDirs()) {
    const text = await fs.readFile(path.join(root, name, "PLAYBOOK.md"), "utf8");
    expect(text.trim().startsWith("# "), name).toBe(true);
    expect(text, name).not.toMatch(/^---$/m);
    expect(text.length, name).toBeGreaterThan(1500);
    expect(text, name).not.toMatch(/# (Web research|Memory|Knowledge library)\b/); // those headings mark the app's own prompt sections
    for (const re of PERSONAL) expect(text, `${name} playbook matches ${re}`).not.toMatch(re);
    expect(text, name).not.toMatch(OVERCLAIM);
  }
});

it("playbooks load only when the model has room: remote providers or a large local context", async () => {
  const analysis = { domains: ["career"], intent: "decision" } as never;
  vi.stubEnv("AI_PROVIDER", "ollama"); vi.stubEnv("OLLAMA_NUM_CTX", "4096"); resetEnvCache();
  expect(playbooksEnabled()).toBe(false);
  const small = await skillInstructions(analysis);
  expect(small).not.toMatch(/: playbook/);
  vi.stubEnv("OLLAMA_NUM_CTX", "32768"); resetEnvCache();
  expect(playbooksEnabled()).toBe(true);
  vi.stubEnv("OLLAMA_NUM_CTX", "4096"); vi.stubEnv("AI_PROVIDER", "remote"); resetEnvCache();
  expect(playbooksEnabled()).toBe(true);
  const large = await skillInstructions(analysis);
  expect(large).toMatch(/: playbook/);
  expect(large.length).toBeGreaterThan(small.length + 2000);
  expect(await skillInstructions(analysis, false)).toBe(small);
});
