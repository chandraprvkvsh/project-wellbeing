/**
 * HTTP API contract (request/response shapes) shared by route handlers and the browser client.
 * Convention: all routes live under /api, return JSON, and on failure return
 *   { error: { code, message, details? }, requestId }   with the matching HTTP status.
 * Dates are ISO-8601 strings. Route handlers are implemented with `route()` from "@/server/http".
 */
import type {
  AdvicePreferences,
  ChatStreamEvent,
  ContextCandidateDTO,
  ContextDocDTO,
  ContextDocSlug,
  ContextVersionDTO,
  ConversationDTO,
  KnowledgeSearchHit,
  KnowledgeSourceDTO,
  MemoryDTO,
  MemoryStatus,
  MemoryType,
  MessageDTO,
  RagDebug,
  StatementKind,
  Permanence,
  Visibility,
} from "@/shared/types";

export type ApiError = { error: { code: string; message: string; details?: unknown }; requestId?: string };

// ============================================================== chat & conversations
/** POST /api/chat  → text/event-stream of `data: <ChatStreamEvent JSON>\n\n` lines. */
export interface ChatRequest {
  /** Omit to start a new conversation (its id arrives in the `meta` event). */
  conversationId?: string;
  message: string;
  /** Re-run the last assistant reply: deletes it and answers the last user message again. `message` is ignored. */
  regenerate?: boolean;
  /** Per-request overrides of settings (web/rag/context) — used e.g. by the composer toggles. */
  overrides?: {
    webSearch?: boolean; rag?: boolean; personalContext?: boolean; debug?: boolean;
    /** Voice/assistant use: at most ~6 model calls, quick research, no post-answer title/summary/memory work, a hard time budget. */
    quick?: boolean;
    /**
     * Quick mode only (ignored without `quick`): the caller's own, lower limits. The server keeps its configured maxima
     * (QUICK_MAX_MODEL_CALLS, QUICK_BUDGET_MS); a hint can only lower them. Out-of-range values are rejected (400).
     * Supported when GET /api/health lists "chat_budget" under `features`.
     */
    budget?: { maxModelCalls?: number; timeMs?: number; answerWords?: number };
    /**
     * New conversations only. The question neither recalls other conversations nor is recalled by them, and nothing is
     * saved to or proposed for memory or Life Context. Saved memories and Life Context can still be read (turn that off
     * with `personalContext: false`). The conversation itself is stored, and stays isolated if it is continued.
     */
    isolated?: boolean;
  };
  /**
   * The user's IANA timezone (e.g. "UTC", from `Intl.DateTimeFormat().resolvedOptions().timeZone`).
   * The server runs in UTC, so this is what makes "today", "tomorrow" and weekday names correct for the user.
   * Invalid values are ignored (falls back to settings.timezone, then the server's TZ).
   */
  timezone?: string;
  /**
   * Optional client-generated UUID for the user message. Sending the same id twice (retry, double-click) stores the
   * message once and the duplicate request is rejected with a `conflict` error instead of producing a second answer.
   */
  clientMessageId?: string;
}
export type { ChatStreamEvent };

/** GET /api/conversations?q=&archived=true|false&starred=true&limit= */
export interface ListConversationsResponse {
  conversations: ConversationDTO[];
}
/** POST /api/conversations  {title?}  → ConversationDTO */
/** GET /api/conversations/:id → */
export interface GetConversationResponse {
  conversation: ConversationDTO;
  messages: MessageDTO[];
}
/** PATCH /api/conversations/:id → ConversationDTO.  Setting `title` locks auto-titling. */
export interface PatchConversationRequest {
  title?: string;
  starred?: boolean;
  archived?: boolean;
}
/** DELETE /api/conversations/:id → 204 */

/** POST /api/messages/:id/feedback {rating, comment?} → 204 ;  DELETE removes it */
export interface FeedbackRequest {
  rating: "up" | "down";
  comment?: string;
}
/** GET /api/messages/:id/debug → RagDebug | 404 (only exists for messages produced while debug mode was on) */
export type MessageDebugResponse = RagDebug;
/** GET /api/messages/:id/passage?evidenceId=… → the retrieved passage behind a citation */
export interface PassageResponse {
  kind: "knowledge_chunk" | "memory" | "context" | "conversation" | "web";
  title: string;
  author?: string | null;
  chapter?: string | null;
  section?: string | null;
  content: string;
  before?: string | null; // previous chunk (context around the passage)
  after?: string | null;
  url?: string | null;
  license?: string | null;
  visibility?: Visibility;
}

// ============================================================== settings / system
/** GET /api/settings → Settings ;  PUT /api/settings (partial) → Settings   (type lives in "@/server/settings") */
export interface SettingsDTO {
  model: string;
  reasoningEffort: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
  webSearchEnabled: boolean;
  researchDepth: "auto" | "quick" | "deep";
  ragEnabled: boolean;
  personalContextEnabled: boolean;
  memoryEnabled: boolean;
  autoSaveMemory: boolean;
  debugMode: boolean;
  showSources: boolean;
  theme: "system" | "light" | "dark";
  /** IANA timezone fallback for "today" (empty = use the browser's). */
  timezone?: string;
  maxRetrievalCandidates: number;
  maxRerankCandidates: number;
  maxContextChunks: number;
}
/** GET /api/health → 200 when healthy, 503 otherwise */
export interface HealthResponse {
  status: "ok" | "degraded";
  db: boolean;
  pgvector: boolean;
  migrations: number;
  openaiConfigured: boolean;
  version: string;
  /** Free space of the data volume; `level` is "low" under ~3 GB and "critical" under ~500 MB (writes are refused). */
  disk?: { freeMb: number; level: "ok" | "low" | "critical" } | null;
  /** Optional API features this server understands, e.g. "chat_budget" (`overrides.budget` on POST /api/chat). */
  features: string[];
}
/** GET /api/prompts → { prompts: PromptDTO[] } ; PUT /api/prompts/:name {content} ; DELETE /api/prompts/:name (reset) */
export interface PromptDTO {
  name: string;
  content: string; // effective (override or default)
  isOverridden: boolean;
  defaultContent: string;
}

// ============================================================== life context
/** GET /api/context → */
export interface ListContextResponse {
  docs: ContextDocDTO[];
}
/** GET /api/context/:slug → */
export interface GetContextResponse {
  doc: ContextDocDTO;
  versions: ContextVersionDTO[];
}
/** PUT /api/context/:slug {content, changeSummary?} → ContextDocDTO (creates a new version, never overwrites history) */
export interface SaveContextRequest {
  content: string;
  changeSummary?: string;
}
/** GET /api/context/:slug/versions/:version → ContextVersionDTO & { content: string } */
export type ContextVersionWithContent = ContextVersionDTO & { content: string };
/** POST /api/context/:slug/restore {version} → ContextDocDTO (creates a NEW version with the old content) */
export interface RestoreContextRequest {
  version: number;
}
/** GET /api/context/:slug/diff?from=1&to=3 → */
export interface ContextDiffResponse {
  from: number;
  to: number;
  parts: Array<{ added?: boolean; removed?: boolean; value: string }>;
}
/** POST /api/context/:slug/regenerate → ContextDocDTO (AI rewrite from approved evidence+memories; new version, source 'regenerate') */

/** POST /api/context/interview {text} → InterviewResponse. Accepts very large narratives (chunked server-side). */
export interface InterviewRequest {
  text: string;
}
export interface InterviewResponse {
  batchId: string;
  candidates: ContextCandidateDTO[];
  stats: { items: number; areas: number; contradictions: number; uncertainties: number };
  summary: string; // e.g. "I found 42 pieces of long-term context across 11 areas."
}
/** GET /api/context/candidates?batchId= → { candidates: ContextCandidateDTO[] } */
/** PATCH /api/context/candidates/:id {statement?, category?, status?: 'approved'|'rejected'|'pending'} → ContextCandidateDTO */
/** POST /api/context/candidates/commit {batchId} → commits all APPROVED candidates of the batch: writes memories + new doc versions */
export interface CommitCandidatesResponse {
  committed: number;
  docs: Array<{ slug: ContextDocSlug; version: number }>;
  memories: number;
}
/** GET /api/context/profile → ProfileSummaryDTO | { profile: null } ;  POST /api/context/profile/regenerate → ProfileSummaryDTO */
export interface ProfileSummaryDTO {
  profile: {
    sections: Array<{ heading: string; body: string }>; // Who I am, What matters to me, ... (generated, not hard-coded)
    generatedAt: string;
    basedOn: { docVersions: number; memories: number };
  } | null;
}
/** GET /api/preferences/advice → AdvicePreferences ; PUT /api/preferences/advice (partial) → AdvicePreferences (also updates preferences.md) */
export type AdvicePreferencesDTO = AdvicePreferences;

// ============================================================== memories
/** GET /api/memories?status=&type=&q=&limit=  (status may be 'all'; default = active+candidate) */
export interface ListMemoriesResponse {
  memories: MemoryDTO[];
}
/** POST /api/memories {content, type?, kind?, domain?, permanence?, importance?, confidence?} → MemoryDTO (user-created ⇒ confirmed) */
export interface CreateMemoryRequest {
  content: string;
  type?: MemoryType;
  kind?: StatementKind;
  domain?: string | null;
  permanence?: Permanence;
  importance?: number;
  confidence?: number;
  occurredAt?: string | null;
  expiresAt?: string | null;
}
/** PATCH /api/memories/:id {content?, importance?, status?: 'active'|'disabled', expiresAt?, ...} → MemoryDTO */
export interface PatchMemoryRequest extends Partial<Omit<CreateMemoryRequest, "type">> {
  status?: Extract<MemoryStatus, "active" | "disabled">;
}
/** DELETE /api/memories/:id → 204 ; POST /api/memories/:id/confirm | /reject → MemoryDTO */
/** POST /api/memories/:id/supersede {content} → { old: MemoryDTO; new: MemoryDTO } */
export interface SupersedeMemoryRequest {
  content: string;
}
/** GET /api/memories/:id/events → { events: Array<{ id, eventType, before, after, reason, createdAt }> } */
/** POST /api/memories/reindex → { reindexed: number } */

// ============================================================== knowledge
/** GET /api/knowledge/sources?category=&visibility=&q= → */
export interface ListKnowledgeSourcesResponse {
  sources: KnowledgeSourceDTO[];
  totals: { sources: number; documents: number; chunks: number; embeddedChunks: number; disabledSources?: number };
}
/** GET /api/knowledge/sources/:id → */
export interface GetKnowledgeSourceResponse {
  source: KnowledgeSourceDTO;
  documents: Array<{ id: string; title: string; status: string; chunkCount: number; charCount: number | null; error: string | null; createdAt: string; version?: number }>;
  jobs: Array<{ id: string; kind: string; status: string; stage: string | null; progress: number; attempts: number; error: string | null; updatedAt: string; stats?: Record<string, unknown> }>;
  outline: Array<{ level: number; title: string }>;
}
/** POST /api/knowledge/upload  multipart/form-data: file, category?, visibility? ('USER_PRIVATE' default), title?, author? → { source: KnowledgeSourceDTO, jobId } (ingestion runs asynchronously) */
/** POST /api/knowledge/sources/:id/reindex → { jobId } ; POST /api/knowledge/sources/:id/ingest → { jobId } ; DELETE /api/knowledge/sources/:id → 204 */
/** POST /api/knowledge/manifest/sync → { created: number; updated: number; total: number } ; POST /api/knowledge/ingest-all → { queued: number } */
/**
 * Live knowledge updates and source management. All JSON unless noted.
 *   GET    /api/knowledge/sources?category=&visibility=&q=&tier=&status=ready|indexing|failed|partial|not_indexed|disabled|missing|stale&includeDeleted=true
 *   PATCH  /api/knowledge/sources/:id {title?, author?, category?, publicationYear?, authority?(0..1), notes?, enabled?, notDuplicate?} → KnowledgeSourceDTO   (edits propagate to citations at once)
 *   DELETE /api/knowledge/sources/:id → 204   soft delete (hidden everywhere; undo with POST …/restore within ~60 s); ?hard=true deletes immediately
 *   POST   /api/knowledge/sources/:id/restore → KnowledgeSourceDTO
 *   POST   /api/knowledge/sources/:id/replace   multipart `file` → { jobId }   (atomic swap; the old version stays searchable until the new one is ready)
 *   GET    /api/knowledge/sources/:id/search?q=&limit= → { hits: KnowledgeSearchHit[], degraded: string[], latencyMs }   (retrieval inside ONE source)
 *   GET    /api/knowledge/sources/:id/contextual → cost estimate { chunks, inputTokens, outputTokens, usd, note }   POST {confirm:true} → { jobId }
 *   POST   /api/knowledge/sources/bulk {ids[], action: 'enable'|'disable'|'reindex'|'delete'|'restore'} → { affected }
 *   POST   /api/knowledge/url {url, visibility?, category?, title?, author?} → { source, jobId }   (SSRF-safe; 400 with a clear message for local/private targets)
 *   GET    /api/knowledge/watcher → WatcherDetails { enabled, folder, lastScanAt, pending, lastError, paused, scanning, intervalSeconds, isLeader, events[] }
 *   POST   /api/knowledge/watcher {action: 'scan'|'pause'|'resume'} → WatcherDetails
 *   POST   /api/knowledge/vectors/reindex → { before, after, ms }   (REINDEX CONCURRENTLY of the HNSW index + VACUUM)
 */
/** GET /api/knowledge/search?q=&limit=&category=&rerank=true|false → */
export interface KnowledgeSearchResponse {
  hits: KnowledgeSearchHit[];
  latencyMs: number;
}
/** GET /api/knowledge/chunks/:id → PassageResponse-like detail for the source inspector */
export interface KnowledgeChunkResponse {
  chunkId: string;
  sourceId: string;
  title: string;
  author: string | null;
  chapter: string | null;
  section: string | null;
  content: string;
  before: string | null;
  after: string | null;
  license: string | null;
  sourceUrl: string | null;
  visibility: Visibility;
}

// ============================================================== global search / data control
/** GET /api/search?q=&types=conversations,memories,context,knowledge → */
export interface GlobalSearchResponse {
  conversations: Array<{ id: string; title: string; snippet: string; updatedAt: string }>;
  memories: Array<{ id: string; content: string; status: MemoryStatus }>;
  context: Array<{ slug: ContextDocSlug; title: string; snippet: string }>;
  knowledge: Array<{ chunkId: string; sourceId: string; title: string; snippet: string }>;
}
/** GET /api/export → application/zip (project-wellbeing-export.zip). No secrets inside. */
/** POST /api/import  multipart/form-data: file (zip) → ImportResponse */
export interface ImportResponse {
  imported: { conversations: number; messages: number; memories: number; contextDocs: number; preferences: number; goals: number };
  warnings: string[];
}
/** POST /api/data/reset {confirm: "DELETE ALL PERSONAL DATA", includeKnowledge?: boolean} → { deleted: Record<string, number> } */
export interface ResetRequest {
  confirm: string;
  includeKnowledge?: boolean;
  /** Backups contain personal data, so they are deleted by default; set true to keep them. */
  keepBackups?: boolean;
}
/** POST /api/data/rebuild-embeddings {scope: 'all'|'personal'|'knowledge'} → { embedded: number } ;  POST /api/data/clear-vectors {scope} → { cleared: number } */
export interface EmbeddingScopeRequest {
  scope: "all" | "personal" | "knowledge";
}
/** POST /api/data/backup → { path: string; bytes: number } (writes into data/backups) ; GET /api/data/backups → { backups: Array<{ name, bytes, createdAt }> } */
/** GET /api/data/stats → { conversations, messages, memories, contextDocs, knowledgeSources, chunks, uploadsBytes } */

// ============================================================== reading list & drop folder
/** GET /api/knowledge/checklist?tier=&category=&status=&q= → reading-list progress */
export interface ChecklistRowDTO {
  sourceId: string;
  id: string;
  title: string;
  author: string | null;
  category: string;
  tier: number | null;
  route: "auto" | "supply";
  status: "ingested" | "partial" | "failed" | "have-file" | "missing" | "auto-pending";
  expectedFilename: string | null;
  localFile: string | null;
  chunks: number;
  error: string | null;
  sourceUrl: string | null;
  license: string | null;
  note: string | null;
}
export interface ChecklistResponse {
  summary: {
    total: number;
    ingested: number;
    haveFile: number;
    missing: number;
    failed: number;
    autoPending: number;
    byTier: Array<{ tier: number; total: number; ingested: number; missing: number; haveFile: number }>;
    byCategory: Array<{ category: string; total: number; ingested: number; missing: number }>;
  };
  rows: ChecklistRowDTO[];
}
/** POST /api/knowledge/scan-folder {unknown?, acceptFuzzy?, retryFailed?, dryRun?} → { id, alreadyRunning } (runs in the background) */
export interface ScanFolderRequest {
  unknown?: "private" | "public" | "skip";
  acceptFuzzy?: boolean;
  retryFailed?: boolean;
  dryRun?: boolean;
}
/** GET /api/knowledge/scan-folder?id= → { scan } (omit id for the latest scan; scan is null if none yet) */
export interface FolderScanOutcomeDTO {
  path: string;
  bytes: number;
  status: "added" | "updated" | "partial" | "unchanged" | "duplicate" | "ambiguous" | "failed" | "unsupported" | "skipped";
  title?: string;
  sourceId?: string;
  matchedBy?: "id" | "metadata" | "fuzzy" | "none";
  matchScore?: number;
  candidates?: Array<{ id: string; title: string; score: number }>;
  chunks?: number;
  errorCode?: string;
  message?: string;
  warnings?: string[];
}
export interface FolderScanDTO {
  id: string;
  status: "running" | "completed" | "failed";
  progress: { total?: number; done?: number; current?: string[]; etaSeconds?: number | null };
  report: { files: number; counts: Record<string, number>; outcomes: FolderScanOutcomeDTO[]; dryRun: boolean; stillMissing: number } | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}
export interface GetFolderScanResponse {
  scan: FolderScanDTO | null;
}
/** POST /api/knowledge/upload accepts an extra multipart field `sourceId` (uuid): attaches the file to that reading-list entry. */

// ============================================================== system status / first-run
/** GET /api/system/status — everything the setup guide, home checklist and sidebar badges need, in one cheap call (no OpenAI call). */
export interface SystemStatusDTO {
  instance?: string;
  openai: { provider?: "ollama" | "openrouter" | "openai" | "remote"; contextWindow?: number; maxOutputTokens?: number; embeddingsEnabled?: boolean; configured: boolean; model: string; utilityModel: string; transcribeModel: string; embeddingModel: string };
  db: { ok: boolean; pgvector: boolean; migrations: number };
  disk: { freeGb: number | null; warn: boolean };
  knowledge: {
    sources: number;
    indexedSources: number;
    chunks: number;
    watcher: { enabled: boolean; folder: string; lastScanAt: string | null; pending: number; lastError: string | null } | null;
  };
  context: { docsWithContent: number; memories: number };
  chat: { conversations: number; messages: number };
  /** Things waiting for the owner's review (drives the sidebar badges). */
  inbox: { memoryCandidates: number; contextCandidates: number; contextBatchId: string | null };
  setup: { completed: boolean; completedAt: string | null };
}
/** POST /api/system/setup {completed: boolean} → { completed } — remembers that the welcome guide was finished/dismissed. */
export interface SetupStateRequest {
  completed: boolean;
}
/** POST /api/system/test-openai → makes one tiny real call and explains the result in plain language. */
export interface TestOpenAIResponse {
  ok: boolean;
  model: string;
  latencyMs: number | null;
  /** Machine-readable reason when !ok. */
  reason: "ok" | "no_key" | "invalid_key" | "no_quota" | "rate_limited" | "model_not_found" | "network" | "unknown";
  /** Human-readable explanation + what to do. */
  message: string;
}
