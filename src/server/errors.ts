/** Structured application errors. Route helpers turn these into `{ error: { code, message, details? } }`. */
export type ErrorCode =
  | "bad_request"
  | "validation_failed"
  | "not_found"
  | "conflict"
  | "forbidden"
  | "rate_limited"
  | "payload_too_large"
  | "unsupported_media_type"
  | "ai_unavailable"
  | "ai_not_configured"
  | "ai_auth_failed"
  | "ai_quota_exceeded"
  | "ai_rate_limited"
  | "ai_model_unavailable"
  | "ai_context_too_long"
  | "ai_empty_response"
  | "db_unavailable"
  | "db_busy"
  | "disk_full"
  | "web_search_unavailable"
  | "rag_unavailable"
  | "library_disabled"
  | "embedding_failed"
  | "internal";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  validation_failed: 422,
  not_found: 404,
  conflict: 409,
  forbidden: 403,
  rate_limited: 429,
  payload_too_large: 413,
  unsupported_media_type: 415,
  ai_unavailable: 503,
  ai_not_configured: 503,
  ai_auth_failed: 503,
  ai_quota_exceeded: 503,
  ai_rate_limited: 429,
  ai_model_unavailable: 503,
  ai_context_too_long: 413,
  ai_empty_response: 502,
  db_unavailable: 503,
  db_busy: 503,
  disk_full: 507,
  web_search_unavailable: 503,
  rag_unavailable: 503,
  library_disabled: 409,
  embedding_failed: 502,
  internal: 500,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }
}

export const AI_UNAVAILABLE_MESSAGE = "AI service unavailable. Your local conversations and data are safe.";
export const AI_NOT_CONFIGURED_MESSAGE = "OpenAI isn't configured: add OPENAI_API_KEY to .env and restart (docker compose up -d). Your local conversations and data are safe, and you can still browse and edit everything.";
export const DB_UNAVAILABLE_MESSAGE = "The database is restarting or unreachable. Your data is safe — try again in a few seconds.";

/** Codes whose AppError message is already user-facing and specific (shown verbatim in chat). */
export function isAiCode(code: string): boolean {
  return code.startsWith("ai_");
}

export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}
