import type JSZip from "jszip";
import { DRM_MESSAGE, IngestError } from "@/server/rag/errors";

/**
 * DRM *detection* only. Project Wellbeing never decrypts, strips or circumvents protection: protected files are
 * refused with a clear message so the user can supply a DRM-free copy they are entitled to.
 */

/** Font-obfuscation / harmless "encryption" algorithms that many DRM-free EPUBs contain. */
const BENIGN_EPUB_ALGORITHMS = ["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"];

export function epubDrmReason(zip: JSZip, encryptionXml: string | null): string | null {
  if (zip.file("META-INF/rights.xml")) return "Adobe Digital Editions (ADEPT) DRM";
  if (zip.file("META-INF/sinf.xml") || zip.file(/META-INF\/.*sinf.*\.xml$/i).length) return "Apple FairPlay DRM";
  if (encryptionXml) {
    const algorithms = [...encryptionXml.matchAll(/Algorithm="([^"]+)"/g)].map((m) => m[1]);
    // Only the EncryptionMethod elements matter; CipherData-wrapped content with an unknown algorithm means real encryption.
    const real = algorithms.filter((a) => !BENIGN_EPUB_ALGORITHMS.includes(a) && !/xmlenc#sha|xmldsig/i.test(a));
    if (real.length) return "encrypted content";
  }
  return null;
}

export function pdfDrmReason(buf: Buffer): string | null {
  // Scan the whole header+trailer region cheaply; Adobe ADEPT PDFs declare an EBX_HANDLER filter; policy-server PDFs use Adobe.PubSec.
  const probe = buf.length > 3_000_000 ? Buffer.concat([buf.subarray(0, 1_500_000), buf.subarray(buf.length - 1_500_000)]) : buf;
  const text = probe.toString("latin1");
  if (text.includes("EBX_HANDLER")) return "Adobe Digital Editions (ADEPT) DRM";
  if (text.includes("Adobe.PubSec")) return "Adobe policy-server DRM";
  return null;
}

export function officeEncryptedReason(buf: Buffer): string | null {
  // A password-protected .docx is an OLE2 compound file (D0 CF 11 E0), not a ZIP.
  return buf.length > 4 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0 ? "password-protected Office document" : null;
}

export function drmError(reason: string): IngestError {
  return new IngestError("drm", `${reason}. ${DRM_MESSAGE}`);
}
