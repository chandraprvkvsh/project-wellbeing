import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Runs after `npm run build`: the browser bundle (.next/static) must contain neither the configured API key nor any
// OpenAI-key-shaped string, nor the env variable name being read client-side. Skipped when no build output exists.
const STATIC = path.resolve(__dirname, "..", "..", ".next", "static");

function* files(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (/\.(js|css|html|json|map)$/.test(e.name)) yield p;
  }
}

describe.skipIf(!fs.existsSync(STATIC))("client bundle secrets", () => {
  it("contains no API key material", () => {
    const key = process.env.OPENAI_API_KEY ?? "";
    const leaks: string[] = [];
    for (const f of files(STATIC)) {
      const txt = fs.readFileSync(f, "utf8");
      if (/\bsk-(proj-|live-|svcacct-)?[A-Za-z0-9_-]{30,}/.test(txt)) leaks.push(`${path.relative(STATIC, f)}: key-shaped string`);
      if (key.length > 12 && txt.includes(key.slice(0, 24))) leaks.push(`${path.relative(STATIC, f)}: configured key`);
      if (/process\.env\.OPENAI_API_KEY/.test(txt)) leaks.push(`${path.relative(STATIC, f)}: reads OPENAI_API_KEY`);
    }
    expect(leaks).toEqual([]);
  });
});
