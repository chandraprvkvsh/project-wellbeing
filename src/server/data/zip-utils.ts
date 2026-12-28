import JSZip from "jszip";
import { AppError } from "@/server/errors";
import { sha256 } from "@/server/util/hash";

export const EXPORT_FORMAT = "project-wellbeing-export";
export const EXPORT_VERSION = 1;

/** Import limits (zip-bomb / zip-slip defences). */
export const IMPORT_LIMITS = {
  maxZipBytes: 500 * 1024 * 1024,
  maxEntries: 50_000,
  maxEntryBytes: 100 * 1024 * 1024,
  maxTotalUncompressedBytes: 768 * 1024 * 1024,
  /** Declared uncompressed ÷ compressed size above which an entry (> 1 MB) is treated as a decompression bomb. */
  maxCompressionRatio: 400,
} as const;

export const ALLOWED_TOP_DIRS = ["conversations", "context", "memories", "settings", "knowledge-manifest", "metadata"] as const;

/** Rejects absolute paths, traversal segments, backslashes, NUL bytes and unknown top-level directories. */
export function assertSafeEntryName(name: string): void {
  if (name.includes("\0") || name.includes("\\") || name.startsWith("/") || /^[a-zA-Z]:/.test(name)) throw new AppError("bad_request", `Unsafe path in archive: ${JSON.stringify(name.slice(0, 80))}`);
  const parts = name.split("/").filter((p, i, a) => !(p === "" && i === a.length - 1));
  if (parts.some((p) => p === ".." || p === "." || p === "")) throw new AppError("bad_request", `Unsafe path in archive: ${JSON.stringify(name.slice(0, 80))}`);
  if (!(ALLOWED_TOP_DIRS as readonly string[]).includes(parts[0])) throw new AppError("bad_request", `Unexpected entry in archive: ${JSON.stringify(parts[0].slice(0, 40))}`);
}

export interface SafeZip {
  zip: JSZip;
  names: string[];
}

/** Loads a zip buffer after enforcing size / entry-count / path / uncompressed-size limits. */
export async function loadSafeZip(buf: Buffer | Uint8Array): Promise<SafeZip> {
  if (buf.length > IMPORT_LIMITS.maxZipBytes) throw new AppError("payload_too_large", "Archive is too large.");
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buf);
  } catch {
    throw new AppError("bad_request", "The file is not a valid zip archive.");
  }
  const entries = Object.values(zip.files);
  if (entries.length > IMPORT_LIMITS.maxEntries) throw new AppError("payload_too_large", "Archive contains too many entries.");
  let total = 0;
  const names: string[] = [];
  for (const e of entries) {
    assertSafeEntryName(e.name);
    if (e.dir) continue;
    // JSZip records the declared uncompressed size in the central directory; check before inflating anything.
    const data = (e as unknown as { _data?: { uncompressedSize?: number; compressedSize?: number } })._data;
    const declared = data?.uncompressedSize ?? 0;
    const packed = Math.max(1, data?.compressedSize ?? 1);
    if (declared > 1024 * 1024 && declared / packed > IMPORT_LIMITS.maxCompressionRatio) throw new AppError("bad_request", `Archive entry looks like a decompression bomb: ${e.name}`);
    if (declared > IMPORT_LIMITS.maxEntryBytes) throw new AppError("payload_too_large", `Archive entry too large: ${e.name}`);
    total += declared;
    if (total > IMPORT_LIMITS.maxTotalUncompressedBytes) throw new AppError("payload_too_large", "Archive expands to too much data.");
    names.push(e.name);
  }
  return { zip, names };
}

export const sha = (s: string | Uint8Array): string => sha256(typeof s === "string" ? s : Buffer.from(s));
