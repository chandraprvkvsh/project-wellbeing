import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..", "..");
function walk(dir: string, exts: string[], out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, exts, out);
    else if (exts.some((x) => e.name.endsWith(x))) out.push(p);
  }
  return out;
}
const rel = (f: string) => path.relative(ROOT, f);
const read = (f: string) => fs.readFileSync(f, "utf8");

/** Structural security regression guards — cheap static checks over the whole source tree. */
describe("security audit (static)", () => {
  const routes = walk(path.join(ROOT, "src/app/api"), ["route.ts"]);
  const serverFiles = walk(path.join(ROOT, "src/server"), [".ts"]);
  const clientFiles = [
    ...walk(path.join(ROOT, "src/components"), [".ts", ".tsx"]),
    ...walk(path.join(ROOT, "src/lib"), [".ts", ".tsx"]),
    ...walk(path.join(ROOT, "src/app"), [".tsx"]).filter((f) => /^\s*["']use client["']/.test(read(f))),
  ];

  it("finds the API routes", () => expect(routes.length).toBeGreaterThan(20));

  it("every API route is wrapped by route() (origin/host checks, rate limit, error mapping) and is force-dynamic", () => {
    const bad = routes.filter((f) => !/\broute(<[^>]*>)?\(/.test(read(f)) || !/export const dynamic = "force-dynamic"/.test(read(f)));
    expect(bad.map(rel)).toEqual([]);
  });

  it("no route handler is exported without the wrapper", () => {
    const bad = routes.filter((f) => /export (async )?function (GET|POST|PUT|PATCH|DELETE)\b/.test(read(f)));
    expect(bad.map(rel)).toEqual([]);
  });

  it("client code never imports server modules or env config (keys stay server-side)", () => {
    const bad = clientFiles.filter((f) => /from ["']@\/server|require\(["']@\/server|process\.env\.OPENAI/.test(read(f)));
    expect(bad.map(rel)).toEqual([]);
  });

  it("no secret/env access outside src/server/config", () => {
    const bad = [...serverFiles, ...clientFiles, ...routes].filter((f) => !f.includes(`${path.sep}server${path.sep}config${path.sep}`)).filter((f) => /process\.env\.(OPENAI|DATABASE)/.test(read(f)));
    expect(bad.map(rel)).toEqual([]);
  });

  it("no code-execution primitives in application code", () => {
    const pattern = /(^|[^\w.])eval\s*\(|new Function\s*\(|child_process|\bexecSync\b|\bspawnSync\b|\bspawn\(|\bexecFile\b|vm\.runIn|require\(["']vm["']\)/;
    const bad = [...serverFiles, ...routes].filter((f) => pattern.test(read(f)));
    expect(bad.map(rel)).toEqual([]);
  });

  it("SQL interpolation is limited to reviewed static fragments (user input only ever goes through $n parameters)", () => {
    // Reviewed 2026-10: every name below is built from literals / `$n` placeholders in code (never from request data).
    const reviewedNames = new Set([
      "where", "base", "cols", "f", "p", "params.length", "LOCAL_USER_ID",
      'where.join(" AND ")', 'sets.join(", ")',
      'where.length ? "WHERE " + where.join(" AND ") : ""',
      'opts.limit ? "LIMIT " + Math.floor(opts.limit) : ""',
      // maintenance/index.ts: `table` iterates a literal as-const tuple of three log-table names (reviewed 2026-10, hardening)
      "table",
      // rag (reviewed 2026-10): `config` is typed "english" | "simple"; sourceSelect() returns a static
      // SELECT; `cs` holds fixed `column = $n` assignments (values are always parameters); ef_search is a clamped integer.
      "config", "sourceSelect()", 'cs.join(", ")', "Math.max(10, Math.min(1000, Math.floor(env().HNSW_EF_SEARCH)))",
    ]);
    const isConstant = (e: string) => /^[A-Z][A-Z0-9_]*$/.test(e);
    const offenders: string[] = [];
    for (const f of [...serverFiles, ...routes]) {
      const txt = read(f);
      const re = /(?:\bquery|queryRows|queryOne|\.query)\s*(?:<[^>]*>)?\(\s*`([^`]*)`/g;
      for (let m = re.exec(txt); m; m = re.exec(txt)) {
        for (const e of m[1].matchAll(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
          const expr = e[1].trim();
          if (!isConstant(expr) && !reviewedNames.has(expr)) offenders.push(`${rel(f)}: \${${expr}}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("active application screens expose no built-in microphone or dictation integration", () => {
    const screens = clientFiles.filter(f => !/^src\/(?:components|lib)\/dictation\//.test(rel(f)));
    expect(screens.filter(f => /from ["']@\/(?:components\/dictation|lib\/dictation)/.test(read(f))).map(rel)).toEqual([]);
  });

  it("the model-facing tool registry exposes no shell or filesystem capability", () => {
    const f = path.join(ROOT, "src/server/tools");
    const bad = walk(f, [".ts"]).filter((x) => /from ["']node:(fs|child_process|net|http|https|vm)|from ["'](fs|child_process)["']|readFile|writeFile|\bfetch\(/.test(read(x)));
    expect(bad.map(rel)).toEqual([]);
  });

  it("markdown rendering never enables raw HTML or images, and security headers include a CSP", () => {
    const md = path.join(ROOT, "src/components/chat/Markdown.tsx");
    if (fs.existsSync(md)) {
      const txt = read(md);
      expect(txt).not.toMatch(/rehype-raw|allowDangerousHtml|dangerouslyAllowHtml/);
      expect(txt).toMatch(/disallowedElements=\{\["img"\]\}/);
      expect(txt).toMatch(/urlTransform/);
    }
    const cfg = read(path.join(ROOT, "next.config.ts"));
    for (const h of ["Content-Security-Policy", "X-Frame-Options", "X-Content-Type-Options", "frame-ancestors 'none'", "connect-src 'self'", "object-src 'none'"]) expect(cfg).toContain(h);
  });

  it("only reviewed files use dangerouslySetInnerHTML", () => {
    const hits = clientFiles.concat(walk(path.join(ROOT, "src/app"), [".tsx"])).filter((f) => /dangerouslySetInnerHTML/.test(read(f))).map(rel);
    expect([...new Set(hits)].filter((f) => f !== "src/app/layout.tsx")).toEqual([]); // layout.tsx: static theme bootstrap string, no user data
  });

  it(".env is git-ignored and .env.example holds no real key", () => {
    expect(read(path.join(ROOT, ".gitignore"))).toMatch(/^\.env$/m);
    const example = read(path.join(ROOT, ".env.example"));
    expect(example).not.toMatch(/^OPEN(?:AI|ROUTER)_API_KEY=\S+/m);
    expect(example).toMatch(/^LOCAL_MODEL=$/m);
    expect(example).not.toMatch(/sk-[A-Za-z0-9_-]{20,}/);
  });
});
