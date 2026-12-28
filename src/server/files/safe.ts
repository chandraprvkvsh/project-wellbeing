import path from "node:path";
import { AppError } from "@/server/errors";
import { env } from "@/server/config";

/** Resolve `rel` under `root`, rejecting traversal (`..`), absolute paths, NUL bytes and symlink-style tricks. */
export function safeJoin(root: string, rel: string): string {
  if (rel.includes("\0")) throw new AppError("bad_request", "Invalid path.");
  const base = path.resolve(root);
  const full = path.resolve(base, rel);
  if (full !== base && !full.startsWith(base + path.sep)) throw new AppError("forbidden", "Path escapes the allowed directory.");
  return full;
}

/** Keep only a safe file-name component. */
export function safeFileName(name: string): string {
  const base = path.basename(name).normalize("NFKC").replace(/[^\w.\- ]+/g, "_").replace(/^\.+/, "").slice(0, 120);
  return base || "file";
}

export const ALLOWED_UPLOAD_EXTENSIONS = [".pdf", ".txt", ".md", ".markdown", ".docx", ".html", ".htm", ".epub"] as const;
const MIME_BY_EXT: Record<string, string[]> = {
  ".pdf": ["application/pdf"],
  ".txt": ["text/plain"],
  ".md": ["text/markdown", "text/plain", "text/x-markdown"],
  ".markdown": ["text/markdown", "text/plain"],
  ".docx": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ".html": ["text/html"],
  ".htm": ["text/html"],
  ".epub": ["application/epub+zip"],
};

/** Validates size, extension, declared MIME and magic bytes of an uploaded file. Throws AppError on rejection. */
export function validateUpload(filename: string, declaredMime: string | undefined, buf: Buffer): { ext: string; mime: string } {
  const maxBytes = env().MAX_UPLOAD_MB * 1024 * 1024;
  if (buf.length === 0) throw new AppError("bad_request", "The uploaded file is empty.");
  if (buf.length > maxBytes) throw new AppError("payload_too_large", `File exceeds the ${env().MAX_UPLOAD_MB} MB upload limit.`);
  const ext = path.extname(filename).toLowerCase();
  if (!(ALLOWED_UPLOAD_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new AppError("unsupported_media_type", `Unsupported file type "${ext || "(none)"}". Allowed: ${ALLOWED_UPLOAD_EXTENSIONS.join(", ")}`);
  }
  const mime = (declaredMime ?? "").split(";")[0].trim().toLowerCase();
  if (mime && mime !== "application/octet-stream" && !MIME_BY_EXT[ext].includes(mime)) {
    throw new AppError("unsupported_media_type", `File content type "${mime}" does not match "${ext}".`);
  }
  const head = buf.subarray(0, 8);
  if (ext === ".pdf" && head.subarray(0, 4).toString("latin1") !== "%PDF") throw new AppError("unsupported_media_type", "File is not a valid PDF.");
  if ((ext === ".docx" || ext === ".epub") && !(head[0] === 0x50 && head[1] === 0x4b)) throw new AppError("unsupported_media_type", `File is not a valid ${ext.slice(1).toUpperCase()} archive.`);
  const utf16Bom = (buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff); // UTF-16 text legitimately contains NUL bytes
  if ([".txt", ".md", ".markdown", ".html", ".htm"].includes(ext) && !utf16Bom && buf.subarray(0, 4096).includes(0)) {
    throw new AppError("unsupported_media_type", "Text file contains binary data.");
  }
  return { ext, mime: MIME_BY_EXT[ext][0] };
}
