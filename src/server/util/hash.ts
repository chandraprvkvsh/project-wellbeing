import { createHash } from "node:crypto";
export const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
export function approxTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
