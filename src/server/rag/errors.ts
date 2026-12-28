/** Why an ingestion failed — stable codes so the CLI, the scan report and the UI can explain it consistently. */
export type IngestErrorCode =
  | "drm" // DRM-protected / copy-restricted: we never decrypt or bypass
  | "scanned_pdf" // image-only PDF, no text layer (no OCR)
  | "too_large"
  | "corrupt"
  | "unsupported_format"
  | "garbled_text"
  | "empty"
  | "acquisition" // download / file missing
  | "embedding"
  | "timeout"
  | "disk_full" // not enough free disk space to index safely
  | "other";

export class IngestError extends Error {
  readonly code: IngestErrorCode;
  constructor(code: IngestErrorCode, message: string) {
    super(message);
    this.name = "IngestError";
    this.code = code;
  }
}

export const DRM_MESSAGE = "DRM-protected: supply a DRM-free copy you are entitled to (Project Wellbeing never decrypts or circumvents DRM).";

export function errorCodeOf(e: unknown): IngestErrorCode {
  if (e instanceof IngestError) return e.code;
  const m = (e as Error)?.message ?? "";
  if (/drm|password|encrypted/i.test(m)) return "drm";
  if (/scanned|no text layer|OCR/i.test(m)) return "scanned_pdf";
  if (/too large|exceeds the/i.test(m)) return "too_large";
  if (/malformed|invalid|corrupt|not a valid/i.test(m)) return "corrupt";
  if (/garbled/i.test(m)) return "garbled_text";
  if (/no readable text|empty/i.test(m)) return "empty";
  if (/disk space|no space left|ENOSPC/i.test(m)) return "disk_full";
  if (/timed? ?out|timeout/i.test(m)) return "timeout";
  if (/download failed|robots|access denied|file not found|requires you to upload|no file and no url/i.test(m)) return "acquisition";
  return "other";
}

/** Failures that say nothing about the file's CONTENT: a retry may well succeed, so they never block a file and are never put on the failed-file ledger. */
export const TRANSIENT_FAILURES: ReadonlySet<string> = new Set(["acquisition", "embedding", "timeout", "disk_full", "other"]);
