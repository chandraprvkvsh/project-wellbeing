import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { assertSafeEntryName, loadSafeZip, IMPORT_LIMITS } from "@/server/data/zip-utils";

const zipOf = async (files: Record<string, string | Buffer>) => {
  const z = new JSZip();
  for (const [k, v] of Object.entries(files)) z.file(k, v);
  return z.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
};

describe("zip safety", () => {
  it.each(["../evil.txt", "conversations/../../evil.json", "/etc/passwd", "conversations\\..\\x.json", "C:/windows/x", "conversations/a\0.json", "unknown-dir/a.json", "conversations//a.json"])(
    "rejects unsafe entry name %j",
    (name) => {
      expect(() => assertSafeEntryName(name)).toThrow();
    },
  );
  it("accepts normal entries", () => {
    for (const n of ["metadata/export.json", "conversations/abc.json", "knowledge-manifest/private/x.pdf", "context/"]) expect(() => assertSafeEntryName(n)).not.toThrow();
  });

  it("rejects an archive containing a zip-slip entry", async () => {
    const buf = await zipOf({ "../evil.txt": "x", "metadata/export.json": "{}" });
    await expect(loadSafeZip(buf)).rejects.toThrow(/Unsafe path/);
  });
  it("rejects an archive with an unexpected top-level directory", async () => {
    await expect(loadSafeZip(await zipOf({ "etc/passwd": "x" }))).rejects.toThrow(/Unexpected entry/);
  });
  it("rejects non-zip data", async () => {
    await expect(loadSafeZip(Buffer.from("definitely not a zip"))).rejects.toThrow(/not a valid zip/);
  });
  it("rejects zip bombs by declared uncompressed size", async () => {
    const buf = await zipOf({ "memories/bomb.json": Buffer.alloc(IMPORT_LIMITS.maxEntryBytes + 1024 * 1024) });
    expect(buf.length).toBeLessThan(5 * 1024 * 1024); // tiny on disk…
    await expect(loadSafeZip(buf)).rejects.toThrow(/too large|decompression bomb/); // …but refused before inflating (by size or by compression ratio)
  });
});
