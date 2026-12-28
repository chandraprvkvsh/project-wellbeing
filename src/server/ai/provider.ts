import type { ZodType } from "zod";
import type { WebSource } from "@/shared/types";
import type { ReasoningEffort } from "@/server/ai/config";

/** One turn of conversation history handed to the model. */
export interface InputMessage {
  role: "user" | "assistant" | "system" | "developer";
  content: string;
}

/** A function tool the model may call. `parameters` is a JSON Schema object (strict mode compatible). */
export interface FunctionToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface CommonRequest {
  /** Overrides the configured chat model. */
  model?: string;
  reasoningEffort?: ReasoningEffort;
  instructions?: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  /** Free-form label for logs/metrics (never content). */
  purpose?: string;
}

export interface TextRequest extends CommonRequest {
  input: string | InputMessage[];
}
export interface TextResult {
  text: string;
  usage: Usage;
  model: string;
}

export interface JsonRequest<T> extends CommonRequest {
  input: string | InputMessage[];
  schema: ZodType<T>;
  /** Name for the structured-output schema (letters/digits/underscore). */
  schemaName: string;
}
export interface JsonResult<T> {
  data: T;
  usage: Usage;
  model: string;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
}

export interface ToolCallRequest {
  id: string;
  name: string;
  /** Raw JSON string exactly as produced by the model. */
  rawArguments: string;
}

export interface StreamRequest extends CommonRequest {
  input: InputMessage[];
  tools?: FunctionToolSpec[];
  /** Runs a model-requested function and returns the string output handed back to the model. Must not throw. */
  executeTool?: (call: ToolCallRequest) => Promise<{ output: string; ok: boolean; summary?: string }>;
  /** Enable the hosted web_search tool. */
  webSearch?: boolean;
  /** Safety cap on model<->tool round trips. */
  maxToolRounds?: number;
}

export interface WebSearchRequest extends CommonRequest {
  /** The search query (already anonymised by the caller). */
  query: string;
}
export interface WebSearchResult {
  /** The model's written findings; web citations appear inline as markdown links. */
  findings: string;
  /** Sources consulted (cited:false) and sources the findings actually cite (cited:true, with a snippet). */
  sources: WebSource[];
  /** Queries the hosted search tool actually ran for this call. */
  queriesRun: string[];
  usage: Usage;
  model: string;
}

export type StreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_start"; id: string; name: string; rawArguments: string }
  | { type: "tool_end"; id: string; name: string; ok: boolean; summary?: string; latencyMs: number }
  | { type: "web_search"; status: "searching" | "completed"; query?: string }
  | { type: "web_sources"; sources: WebSource[] }
  /**
   * `incomplete`: the model stopped early (e.g. "max_output_tokens", "content_filter") — the text so far is partial.
   * `refusal`: the text is a model refusal (policy), streamed as ordinary text so the user sees it.
   */
  | { type: "completed"; text: string; usage: Usage; model: string; incomplete?: string; refusal?: boolean };

/**
 * Provider abstraction: the rest of the app never imports an SDK directly.
 * Implementations: OpenAIProvider (Responses API).
 */
export interface AIProvider {
  readonly name: string;
  generateText(req: TextRequest): Promise<TextResult>;
  /** Structured output validated against a zod schema. Retries once on malformed output. */
  generateJSON<T>(req: JsonRequest<T>): Promise<JsonResult<T>>;
  /** Streams an answer, transparently running the function-tool loop and hosted web search. */
  stream(req: StreamRequest): AsyncGenerator<StreamEvent>;
  /** One non-streaming call that uses the hosted web_search tool and returns findings + sources (research pipeline). */
  searchWeb(req: WebSearchRequest): Promise<WebSearchResult>;
}
