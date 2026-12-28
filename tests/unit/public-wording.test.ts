import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

describe("provider calls are opt-in", () => {
  it("opening setup or settings never fires the provider connection test by itself", () => {
    const checks = read("src/components/system/SystemChecks.tsx");
    const guide = read("src/components/setup/SetupGuide.tsx");
    expect(checks).not.toMatch(/autoTest|autoRan/);
    expect(guide).not.toMatch(/autoTest/);
    // the only caller of the test endpoint is the click handler
    expect(checks.match(/void test\(\)|useEffect\(/g) ?? []).toEqual([]);
    expect(checks).toContain("onClick={test}");
  });
  it("README describes the test as a manual action", () => {
    expect(read("README.md")).toMatch(/runs only when you click it: nothing is sent to the provider when the setup guide or Settings opens/i);
  });
  it("the privacy page documents the link filter as a heuristic with its limits and the conservative known-source behaviour", () => {
    const readme = read("docs/SECURITY-AND-PRIVACY.md");
    expect(readme).toMatch(/Link filter \(heuristic, not data-loss prevention\)/);
    expect(readme).toMatch(/base64/);
    expect(readme).toMatch(/cited source whose address merely echoes three words/);
  });
});

describe("the library starts empty: no stale promises of bundled content", () => {
  const files = [
    "src/components/knowledge/KnowledgeView.tsx",
    "src/server/tools/index.ts",
    "src/components/setup/SetupGuide.tsx",
    "src/server/ai/openrouter-provider.ts",
    "skills/README.md",
    "src/shared/api.ts",
  ];
  it.each(files)("%s makes no claim about bundled classics or free models", (rel) => {
    const text = read(rel);
    expect(text).not.toMatch(/public-domain (works|classics)|indexed for you|fill the library|curated library|free model/i);
  });
  it("the maintenance menu does not promise a reading-list refresh of bundled titles", () => {
    expect(read("src/components/knowledge/KnowledgeView.tsx")).not.toContain("Update the reading list");
  });
});
