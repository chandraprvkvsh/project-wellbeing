import { getProviderSecret } from "@/server/ai/provider-secret";
import { env } from "@/server/config";

/** Keys that may hold credentials. Applied to settings/preferences exports (broad) — never export such values. */
const SECRET_KEY_BROAD = /api[_-]?key|secret|token|password|passwd|authorization|bearer|credential/i;
/** Narrower pattern for free-form message metadata, where harmless keys such as `inputTokens` are legitimate. */
const SECRET_KEY_NARROW = /api[_-]?key|secret|password|passwd|authorization|bearer|credential|(^|[_-])(access|auth|refresh|session)[_-]?token$/i;
const KEY_LIKE_VALUE = /\bsk-(?:proj-|live-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g;

export function isSecretKey(key: string, broad = true): boolean {
  return (broad ? SECRET_KEY_BROAD : SECRET_KEY_NARROW).test(key);
}

/** Recursively drops object keys that look like secrets and masks OpenAI-key-shaped string values. */
export function stripSecrets<T>(value: T, broad = true): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return v.replace(KEY_LIKE_VALUE, "[REDACTED]");
    if (v instanceof Date) return v.toISOString(); // pg returns Date objects; they must survive the walk
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (isSecretKey(k, broad)) continue;
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/** Last line of defence: remove the literal server-side API key from any serialised text. */
export function scrubLiteralSecrets(text: string): string {
  const e = env();
  for (const key of [e.OPENAI_API_KEY, e.OPENROUTER_API_KEY, e.REMOTE_API_KEY, getProviderSecret()]) {
    if (key.length > 8) text = text.split(key).join("[REDACTED]");
  }
  return text;
}
