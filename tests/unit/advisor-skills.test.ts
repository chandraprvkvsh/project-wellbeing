import { expect, it } from "vitest";
import { selectSkills, skillInstructions } from "@/server/skills";

it("selects bounded, local domain procedures without model-controlled paths", async () => {
  expect(selectSkills({ domains: ["career", "finance"], intent: "decision" })).toEqual(["life-planning", "work-decisions", "money-decisions", "advice-review"]);
  expect(selectSkills({ domains: [], intent: "emotional_support" })).toContain("habits-and-recovery");
  const instructions = await skillInstructions({ domains: ["relationships"], intent: "factual" });
  expect(instructions).toContain("Life planning");
  expect(instructions).toContain("Relationships and boundaries");
  expect(instructions).not.toContain("Money decisions");
});

it("covers the business, habits and family context domains", () => {
  expect(selectSkills({ domains: ["business", "habits", "family"], intent: "advice" })).toEqual(["life-planning", "work-decisions", "habits-and-recovery", "relationships", "advice-review"]);
});

it('includes the actual career procedure body, not just its selected filename', async () => {
  const instructions = await skillInstructions({domains:['career'],intent:'decision'});
  expect(instructions).toContain('Work and career decisions');
  expect(instructions).toContain('financial runway');
  expect(instructions).toContain('Do not infer compensation');
});

it('keeps every packaged procedure outside valid metadata so none silently disappears', async () => {
  const fs=await import('node:fs/promises'); const {parse}=await import('yaml');
  for(const name of selectSkills({domains:['career','health','relationships','finance'],intent:'decision'})) {
    const text=await fs.readFile(`skills/${name}/SKILL.md`,'utf8');
    const match=text.match(/^---\n([\s\S]*?)\n---\n([\s\S]+)$/); expect(match,name).not.toBeNull();
    const meta=parse(match![1]); expect(meta.name).toBe(name); expect(typeof meta.description).toBe('string');
    expect(match![2].trim().startsWith('# '),name).toBe(true);
  }
});
