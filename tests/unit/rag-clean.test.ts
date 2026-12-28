import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { chunkingLooksSane, detectLanguage, isFrontBackMatter, looksScanned, normaliseTypography, stripFrontBackMatter } from "@/server/rag/clean";
import { epubDrmReason, officeEncryptedReason, pdfDrmReason } from "@/server/rag/drm";
import { errorCodeOf, IngestError } from "@/server/rag/errors";
import { parseEpub } from "@/server/rag/parsers/epub";

describe("typography + front/back matter", () => {
  it("repairs ligatures, soft hyphens and odd spaces", () => {
    expect(normaliseTypography("ef­ﬁcient ﬂow of ﬀ")).toBe("efficient flow of ff");
  });
  it("recognises copyright pages, praise, dedications, indexes", () => {
    for (const t of ["Copyright", "Praise for River Maps", "Also by Alex Sampleton", "Dedication", "Acknowledgments", "About the Author", "Index", "Title Page"]) expect(isFrontBackMatter(t), t).toBe(true);
    for (const t of ["Chapter 1", "Introduction", "The Habit Loop", "Notes on Method"]) expect(isFrontBackMatter(t), t).toBe(false);
  });
  it("strips such sections but never empties a document", () => {
    const sec = (title: string) => ({ path: [title], text: "x ".repeat(200) });
    expect(stripFrontBackMatter([sec("Copyright"), sec("Chapter 1"), sec("Chapter 2"), sec("Index")]).map((s) => s.path[0])).toEqual(["Chapter 1", "Chapter 2"]);
    expect(stripFrontBackMatter([sec("Copyright"), sec("Index")])).toHaveLength(2);
  });
});

describe("language + quality heuristics", () => {
  it("detects English vs non-English", () => {
    const en = "The quick brown fox jumps over the lazy dog and the cat is on the mat with a hat that was in the house. ".repeat(20);
    const es = "El rápido zorro marrón salta sobre el perro perezoso y el gato está en la alfombra con un sombrero que estaba en la casa. ".repeat(20);
    expect(detectLanguage(en).language).toBe("en");
    expect(detectLanguage(es).language).toBe("other");
  });
  it("flags scans and weird chunking", () => {
    expect(looksScanned(200, 500)).toBe(true);
    expect(looksScanned(200, 200 * 1800)).toBe(false);
    expect(chunkingLooksSane(100_000, 1, 25_000)).toMatch(/few chunks/);
    expect(chunkingLooksSane(100_000, 200, 450)).toBeNull();
  });
});

describe("DRM detection (detect and refuse — never decrypt)", () => {
  it("detects Adobe ADEPT PDFs and Office password files", () => {
    expect(pdfDrmReason(Buffer.from("%PDF-1.7\n1 0 obj << /Filter /EBX_HANDLER >>"))).toMatch(/ADEPT/);
    expect(pdfDrmReason(Buffer.from("%PDF-1.4\nplain"))).toBeNull();
    expect(officeEncryptedReason(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0]))).toMatch(/password/);
    expect(officeEncryptedReason(Buffer.from("PK\x03\x04"))).toBeNull();
  });
  it("detects EPUB DRM but tolerates font obfuscation", async () => {
    const mk = async (files: Record<string, string>) => {
      const z = new JSZip();
      for (const [k, v] of Object.entries(files)) z.file(k, v);
      return z;
    };
    const obf = '<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/></EncryptedData></encryption>';
    const real = '<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/></EncryptedData></encryption>';
    expect(epubDrmReason(await mk({ a: "x" }), obf)).toBeNull();
    expect(epubDrmReason(await mk({ a: "x" }), real)).toMatch(/encrypted/);
    expect(epubDrmReason(await mk({ "META-INF/rights.xml": "<r/>" }), null)).toMatch(/ADEPT/);
  });
  it("parseEpub refuses a DRM EPUB with the standard message", async () => {
    const z = new JSZip();
    z.file("mimetype", "application/epub+zip");
    z.file("META-INF/rights.xml", "<rights/>");
    const buf = await z.generateAsync({ type: "nodebuffer" });
    await expect(parseEpub(buf)).rejects.toThrow(/DRM-protected: supply a DRM-free copy/);
  });
});

describe("error codes", () => {
  it("maps typed and legacy errors to stable codes", () => {
    expect(errorCodeOf(new IngestError("drm", "x"))).toBe("drm");
    expect(errorCodeOf(new Error("Malformed PDF: bad"))).toBe("corrupt");
    expect(errorCodeOf(new Error("No text layer found — scanned"))).toBe("scanned_pdf");
    expect(errorCodeOf(new Error("File exceeds the 80 MB download limit"))).toBe("too_large");
    expect(errorCodeOf(new Error("something odd"))).toBe("other");
  });
});
