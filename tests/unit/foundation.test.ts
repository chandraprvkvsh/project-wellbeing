import { describe, expect, it } from "vitest";
import { z } from "zod";
import { safeJoin, validateUpload } from "@/server/files/safe";
import { renderTemplate } from "@/server/prompts";
import { toStrictJsonSchema } from "@/server/ai/openai-provider";
import { withRetry } from "@/server/util/retry";
import { queryOne } from "@/server/db";
import { closePool } from "@/server/db";
import { afterAll } from "vitest";

afterAll(() => closePool());

describe("foundation", () => {
  it("uses the isolated test database", async () => {
    const r = await queryOne<{ current_database: string }>("SELECT current_database()");
    expect(r?.current_database).toMatch(/^wellbeing_test/);
    const ext = await queryOne<{ extname: string }>("SELECT extname FROM pg_extension WHERE extname='vector'");
    expect(ext?.extname).toBe("vector");
  });
  it("blocks path traversal", () => {
    expect(() => safeJoin("/tmp/root", "../etc/passwd")).toThrow();
    expect(safeJoin("/tmp/root", "a/b.txt")).toBe("/tmp/root/a/b.txt");
  });
  it("validates uploads by extension, mime and magic bytes", () => {
    expect(() => validateUpload("x.exe", undefined, Buffer.from("MZ"))).toThrow();
    expect(() => validateUpload("x.pdf", "application/pdf", Buffer.from("not a pdf"))).toThrow();
    expect(validateUpload("x.pdf", "application/pdf", Buffer.from("%PDF-1.7 ..."))).toMatchObject({ ext: ".pdf" });
  });
  it("renders prompt templates", () => {
    expect(renderTemplate("Hi {{name}}{{missing}}!", { name: "Sam" })).toBe("Hi Sam!");
  });
  it("produces strict JSON schemas", () => {
    const js = toStrictJsonSchema(z.object({ a: z.string(), b: z.array(z.object({ c: z.number().nullable() })) })) as any;
    expect(js.additionalProperties).toBe(false);
    expect(js.properties.b.items.additionalProperties).toBe(false);
    expect(js.required).toEqual(["a", "b"]);
  });
  it("retries transient errors with backoff", async () => {
    let n = 0;
    const out = await withRetry(async () => { if (++n < 3) throw Object.assign(new Error("x"), { status: 503 }); return "ok"; }, { baseMs: 1 });
    expect(out).toBe("ok");
    expect(n).toBe(3);
  });
});
