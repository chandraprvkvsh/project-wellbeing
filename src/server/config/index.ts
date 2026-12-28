import path from "node:path";
import { z } from "zod";

/**
 * Centralised, validated environment configuration. NEVER read process.env elsewhere in server code
 * (except tests). Secrets (OPENAI_API_KEY) exist only here, server-side.
 */
const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : ["1", "true", "yes", "on"].includes(v.toLowerCase())));
const int = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : Number.parseInt(v, 10)))
    .pipe(z.number().int());

const EnvSchema = z.object({
  AI_PROVIDER: z.enum(["ollama", "openrouter", "openai", "remote"]).default("ollama"),
  REMOTE_BASE_URL: z.union([z.string().url(), z.literal("")]).default(""),
  REMOTE_API_KEY: z.string().default(""),
  REMOTE_MODEL: z.string().default(""),
  RESEARCH_READER_URL: z.string().default(""),
  ADVICE_REVIEW_ENABLED: bool(false),
  /** Recall earlier conversations into answers (off for the Jarvis profile: each question stands alone). */
  CONVERSATION_RECALL_ENABLED: bool(true),
  /** Hard time budget of a `quick` (voice) request, end to end. */
  QUICK_BUDGET_MS: int(60000).pipe(z.number().min(1000).max(300000)),
  /** Most model calls a `quick` request may make (a caller's `overrides.budget` can only lower it). */
  QUICK_MAX_MODEL_CALLS: int(6).pipe(z.number().min(1).max(20)),
  REMOTE_CONTEXT_WINDOW: int(131072).pipe(z.number().min(32768).max(262144)),
  REMOTE_MAX_OUTPUT_TOKENS: int(16384).pipe(z.number().min(512).max(16384)),
  OLLAMA_BASE_URL: z.string().url().default("http://127.0.0.1:11434"),
  OLLAMA_MODEL: z.string().default(""),
  OLLAMA_NUM_CTX: int(4096).pipe(z.number().min(2048).max(131072)),
  OLLAMA_REQUEST_TIMEOUT_MS: int(180000).pipe(z.number().min(1000).max(1800000)),
  OLLAMA_EVIDENCE_MAX_CHARS: int(7500).pipe(z.number().min(1000).max(200000)),
  LOCAL_RESEARCH_TIMEOUT_MS: int(180000).pipe(z.number().min(1000).max(1800000)),
  MEMORY_RETRIEVAL_LIMIT: int(6).pipe(z.number().min(1).max(40)),
  EVIDENCE_TOKEN_BUDGET: int(7000).pipe(z.number().min(1000).max(48000)),
  EVIDENCE_MAX_ITEM_CHARS: int(1400).pipe(z.number().min(200).max(12000)),
  LIFE_CONTEXT_MAX_SECTIONS: int(6).pipe(z.number().min(1).max(40)),
  LIFE_CONTEXT_MAX_CHARS: int(5000).pipe(z.number().min(1000).max(150000)),
  CONVERSATION_TOKEN_BUDGET: int(6000).pipe(z.number().min(1000).max(196608)),
  CONVERSATION_MAX_MESSAGES: int(12).pipe(z.number().min(2).max(1024)),
  CONVERSATION_MESSAGE_MAX_CHARS: int(12000).pipe(z.number().min(1000).max(150000)),
  SEARXNG_URL: z.string().url().default("http://127.0.0.1:8080"),
  SECURE_MODE: bool(false),
  SECURE_INSTANCE_NAME: z.string().max(32).default(''),
  OPENROUTER_API_KEY: z.string().default(""),
  OPENROUTER_BASE_URL: z.string().url().default("https://openrouter.ai/api/v1"),
  // "true" keeps OpenRouter's own web plugin for a proxy host; unset = only for openrouter.ai (a self-hosted server searches through SearXNG).
  OPENROUTER_WEB_PLUGIN: z.enum(["true", "false"]).optional(),
  OPENROUTER_MODEL: z.string().default(""),
  OPENROUTER_UTILITY_MODEL: z.string().optional(),
  EMBEDDINGS_ENABLED: bool(false),
  OPENAI_API_KEY: z.string().optional().default(""),
  OPENAI_BASE_URL: z.string().optional(),
  OPENAI_MODEL: z.string().default(""),
  OPENAI_REASONING_EFFORT: z.enum(["none", "minimal", "low", "medium", "high", "xhigh"]).default("none"),
  OPENAI_EMBEDDING_MODEL: z.string().default(""),
  OPENAI_EMBEDDING_DIMENSIONS: int(1536),
  EMBEDDING_PRICE_PER_M: z.string().optional().transform(v => v === undefined || v === "" ? undefined : Number(v)).pipe(z.number().finite().min(0).optional()),
  /** Cheaper model used for utility calls (titles, extraction, rerank, query analysis). Defaults to OPENAI_MODEL. */
  OPENAI_UTILITY_MODEL: z.string().optional(),
  OPENAI_UTILITY_REASONING_EFFORT: z.enum(["none", "minimal", "low", "medium", "high", "xhigh"]).default("low"),
  DATABASE_URL: z.string().default("postgres://wellbeing:wellbeing@localhost:5432/wellbeing"),
  DATA_DIR: z.string().default(path.resolve(process.cwd(), "data")),
  PROMPTS_DIR: z.string().default(path.resolve(process.cwd(), "prompts")),
  KNOWLEDGE_DIR: z.string().default(path.resolve(process.cwd(), "knowledge")),
  MIGRATIONS_DIR: z.string().default(path.resolve(process.cwd(), "migrations")),
  /** Core feature: the advisor researches the web by default. Set false for a fully offline install. */
  WEB_SEARCH_ENABLED: bool(true),
  /** "tool" (default): the chat model calls the multi-pass `research_web` tool. "hosted": legacy single hosted web_search call. */
  RESEARCH_MODE: z.enum(["tool", "hosted"]).default("tool"),
  /** Reasoning effort for the optional research critique pass. */
  RESEARCH_REFLECT_EFFORT: z.enum(["low", "medium", "high", "xhigh"]).default("medium"),
  RAG_ENABLED: bool(false),
  MAX_RETRIEVAL_CANDIDATES: int(40),
  MAX_RERANK_CANDIDATES: int(24),
  MAX_CONTEXT_CHUNKS: int(8),
  MAX_UPLOAD_MB: int(25),
  /** Knowledge folder watcher: polls knowledge/sources and indexes new/changed files automatically. */
  KNOWLEDGE_WATCH: bool(false),
  KNOWLEDGE_WATCH_INTERVAL_S: int(15),
  /** Hard time limit for ingesting one file. */
  INGEST_TIMEOUT_MIN: int(30),
  /** Opt-in contextual retrieval: an LLM-written situating prefix per chunk (better recall, costs utility-model tokens). */
  CONTEXTUAL_RETRIEVAL: bool(false),
  /** Assumed utility-model prices (USD per million tokens) used ONLY for the cost estimate shown before contextual indexing. */
  CONTEXTUAL_PRICE_IN_PER_M: z.string().optional().transform((v) => (v ? Number(v) : 0)).pipe(z.number().min(0)),
  CONTEXTUAL_PRICE_OUT_PER_M: z.string().optional().transform((v) => (v ? Number(v) : 0)).pipe(z.number().min(0)),
  /** pgvector HNSW search breadth per query (40–200; higher = better recall, slower). */
  HNSW_EF_SEARCH: int(100),
  /** Largest single file the drop-folder / manifest ingestion will read (your own books can be big PDFs). */
  MAX_INGEST_FILE_MB: int(250),
  RATE_LIMIT_PER_MINUTE: int(120),
  /** Extra Host header values accepted by the API (comma-separated). localhost/127.0.0.1/[::1] are always allowed. */
  ALLOWED_HOSTS: z.string().optional().default(""),
  /** --- hardening / limits (all optional; sensible defaults) ----------------------------------------------------- */
  /** Fallback IANA timezone when neither the browser nor Settings supplies one (the container runs in UTC). */
  APP_TIMEZONE: z.string().optional().default(""),
  /** Postgres per-statement timeout (ms) for app queries; 0 disables. Migrations/maintenance run without it. */
  DB_STATEMENT_TIMEOUT_MS: int(120_000),
  /** Max ms to wait for a free pool connection / to connect before failing with a friendly "database busy" error. */
  DB_CONNECT_TIMEOUT_MS: int(15_000),
  /** Max concurrent NON-streaming model calls (analysis, extraction, rerank, searches…): a burst waits instead of tripping 429s. */
  AI_MAX_CONCURRENCY: int(6),
  /** Abort a model stream that has produced no event for this many seconds. */
  AI_STREAM_IDLE_SECONDS: int(180),
  /** Largest accepted JSON request body in KB (the context interview route allows more). */
  MAX_JSON_BODY_KB: int(2048),
  /** Longest chat message accepted, in characters. */
  MAX_CHAT_MESSAGE_CHARS: int(30_000),
  /** Refuse export/backup/import/ingest when free disk would drop below this (MB). */
  MIN_FREE_DISK_MB: int(500),
  /** UI shows a low-disk warning below this many MB free. */
  WARN_FREE_DISK_MB: int(3072),
  /** Maintenance: delete retrieval/tool/web-research logs older than this many days (0 = keep forever). */
  LOG_RETENTION_DAYS: int(90),
  /** Maintenance: keep at most this many cached embeddings (oldest pruned first; they are re-creatable). */
  MAX_EMBEDDING_CACHE_ROWS: int(200_000),
  /** data/logs/app.log is rotated when it exceeds this size (MB); LOG_KEEP_FILES rotated files are kept. */
  LOG_MAX_MB: int(10),
  LOG_KEEP_FILES: int(5),
  /** Automatic backups kept in data/backups. */
  BACKUP_KEEP: int(10),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  LOG_CONTENT: bool(false),
  NODE_ENV: z.string().default("development"),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | undefined;
export function env(): Env {
  cached ??= EnvSchema.parse(process.env);
  return cached;
}

/** Test hook: drop the memoised env after mutating process.env. */
export function resetEnvCache(): void {
  cached = undefined;
}

export const LOCAL_USER_ID = "00000000-0000-0000-0000-000000000001";

export function dataPaths() {
  const root = path.resolve(env().DATA_DIR);
  return {
    root,
    uploads: path.join(root, "uploads"),
    knowledge: path.join(root, "knowledge"),
    context: path.join(root, "context"),
    config: path.join(root, "config"),
    exports: path.join(root, "exports"),
    backups: path.join(root, "backups"),
    logs: path.join(root, "logs"),
  };
}

export const EMBEDDING_DIMENSIONS_DB = 1536; // fixed by migrations/001_init.sql
