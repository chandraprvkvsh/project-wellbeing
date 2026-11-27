import OpenAI from "openai";
import pLimit from "p-limit";
import { z } from "zod";
import type { WebSource } from "@/shared/types";
import { AppError, AI_UNAVAILABLE_MESSAGE } from "@/server/errors";
import { env } from "@/server/config";
import { classifyAiError, notConfiguredError } from "@/server/ai/errors";
import { redactSecrets } from "@/server/util/sanitize";
import { logger } from "@/server/log";
import { withRetry } from "@/server/util/retry";
import { aiEnvConfig, type ReasoningEffort } from "@/server/ai/config";
import type {
  AIProvider,
  CommonRequest,
  InputMessage,
  JsonRequest,
  JsonResult,
  StreamEvent,
  StreamRequest,
  TextRequest,
  TextResult,
  ToolCallRequest,
  Usage,
  WebSearchRequest,
  WebSearchResult,
} from "@/server/ai/provider";

/* eslint-disable @typescript-eslint/no-explicit-any */

let client: OpenAI | undefined;
function getClient(): OpenAI {
  const cfg = aiEnvConfig();
  if (!cfg.apiKey) throw notConfiguredError();
  client ??= new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseURL, maxRetries: 0, timeout: 180_000 });
  return client;
}

let limiter: ReturnType<typeof pLimit> | undefined;
/** Bounds concurrent non-streaming calls so a fan-out (4 parallel searches + analysis + extraction) cannot trip rate limits. */
function limited<T>(fn: () => Promise<T>): Promise<T> {
  limiter ??= pLimit(Math.max(1, env().AI_MAX_CONCURRENCY));
  return limiter(fn);
}

/** The shared SDK client (for light admin calls such as model validation). Throws ai_not_configured without a key. */
export function openaiClient(): OpenAI {
  return getClient();
}

/** Drop the cached client (tests / key rotation). */
export function resetOpenAIClient(): void {
  client = undefined;
}

function toAppError(e: unknown, model?: string): AppError {
  if (e instanceof AppError) return e;
  const err = e as { status?: number; message?: string; name?: string; code?: string };
  const out = classifyAiError(e, { model });
  if (out.code !== "bad_request" || !/cancelled/i.test(out.message)) logger().warn({ status: err?.status, code: err?.code, mapped: out.code, err: redactSecrets(err?.message) }, "openai call failed");
  return out;
}

/**
 * Ends a stream that has gone silent: a hung connection must never leave the UI "typing" forever. The consumer sees
 * a normal AppError (partial text is kept by the caller).
 */
export async function* withIdleTimeout<T>(source: AsyncIterable<T>, idleMs: number, onStall?: () => void): AsyncGenerator<T> {
  const it = source[Symbol.asyncIterator]();
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stall = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AppError("ai_unavailable", AI_UNAVAILABLE_MESSAGE, { detail: `no data from the model for ${Math.round(idleMs / 1000)}s` })), idleMs);
      });
      let r: IteratorResult<T>;
      try {
        r = await Promise.race([it.next(), stall]);
      } catch (e) {
        if (e instanceof AppError) onStall?.();
        throw e;
      } finally {
        clearTimeout(timer);
      }
      if (r.done) return;
      yield r.value;
    }
  } finally {
    void Promise.resolve(it.return?.()).catch(() => undefined);
  }
}

function inputItems(input: string | InputMessage[]): any {
  if (typeof input === "string") return input;
  return input.map((m) => ({ role: m.role, content: m.content }));
}

function reasoningParam(effort?: ReasoningEffort) {
  const e = effort ?? aiEnvConfig().reasoningEffort;
  return { effort: e };
}

function baseParams(req: CommonRequest) {
  const cfg = aiEnvConfig();
  const params: Record<string, unknown> = {
    model: req.model ?? cfg.model,
    // Request no response storage; provider retention policies still apply.
    store: false,
    reasoning: reasoningParam(req.reasoningEffort),
    // Omit optional temperature parameters for broad model compatibility.
  };
  if (req.instructions) params.instructions = req.instructions;
  if (req.maxOutputTokens) params.max_output_tokens = req.maxOutputTokens;
  return params;
}

function toUsage(u: any): Usage {
  if (!u) return {};
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    reasoningTokens: u.output_tokens_details?.reasoning_tokens,
    cachedTokens: u.input_tokens_details?.cached_tokens,
  };
}

function addUsage(a: Usage, b: Usage): Usage {
  const s = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  return {
    inputTokens: s(a.inputTokens, b.inputTokens),
    outputTokens: s(a.outputTokens, b.outputTokens),
    reasoningTokens: s(a.reasoningTokens, b.reasoningTokens),
    cachedTokens: s(a.cachedTokens, b.cachedTokens),
  };
}

/** Normalises a model/search-provided URL. Only http(s) survives (javascript:/data: links must never reach the UI). */
function cleanUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    u.searchParams.delete("utm_source");
    return u.toString().replace(/\?$/, "");
  } catch {
    return "";
  }
}
/** The sentence (or line) of `text` containing character offset `at`, trimmed to a snippet-sized excerpt. */
export function sentenceAround(text: string, at: number): string | undefined {
  if (!text) return undefined;
  // url_citation start_index points at the citation markup that *follows* the claim, so anchor on the char before it.
  const i = Math.min(Math.max(at - 1, 0), text.length - 1);
  const before = Math.max(text.lastIndexOf("\n", i), text.lastIndexOf(". ", i), -1);
  const afterCandidates = [text.indexOf("\n", i), text.indexOf(". ", i)].filter((n) => n >= 0);
  const after = afterCandidates.length ? Math.min(...afterCandidates) : text.length;
  const raw = text.slice(before + 1, after + 1).replace(/\(?\[[^\]]*\]\([^)]*\)\)?/g, "").replace(/[*_`>#]+/g, " ").replace(/^[\s-]+/, "").replace(/\s+/g, " ").trim();
  if (!raw) return undefined;
  return raw.length > 280 ? raw.slice(0, 277).replace(/\s+\S*$/, "") + "…" : raw;
}

function isHttpUrl(raw: string): boolean {
  try {
    const p = new URL(raw).protocol;
    return p === "http:" || p === "https:";
  } catch {
    return false;
  }
}

function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname.replace(/^www\./, "");
  } catch {
    return raw;
  }
}

/** z.toJSONSchema output adapted for OpenAI strict structured outputs. */
export function toStrictJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, any>;
  delete js.$schema;
  const strictify = (node: any): void => {
    if (!node || typeof node !== "object") return;
    if (node.type === "object" && node.properties) {
      node.additionalProperties = false;
      node.required = Object.keys(node.properties);
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(strictify);
      else if (v && typeof v === "object") strictify(v);
    }
  };
  strictify(js);
  return js;
}

export class OpenAIProvider implements AIProvider {
  readonly name = "openai";

  async generateText(req: TextRequest): Promise<TextResult> {
    const started = performance.now();
    try {
      const res: any = await limited(() => withRetry(() => getClient().responses.create({ ...baseParams(req), input: inputItems(req.input) } as any, { signal: req.signal }), { signal: req.signal }));
      const usage = toUsage(res.usage);
      logger().info({ purpose: req.purpose, model: res.model, ms: Math.round(performance.now() - started), ...usage }, "ai.generateText");
      return { text: res.output_text ?? "", usage, model: res.model };
    } catch (e) {
      throw toAppError(e, req.model ?? aiEnvConfig().model);
    }
  }

  async generateJSON<T>(req: JsonRequest<T>): Promise<JsonResult<T>> {
    const started = performance.now();
    const jsonSchema = toStrictJsonSchema(req.schema);
    let lastError = "";
    let usage: Usage = {};
    for (let attempt = 0; attempt < 2; attempt++) {
      const extra =
        attempt === 0 ? "" : `\n\nYour previous reply was not valid for the required schema (${lastError}). Reply again with ONLY valid JSON.`;
      const input: any = typeof req.input === "string" ? req.input + extra : [...inputItems(req.input), ...(extra ? [{ role: "user", content: extra }] : [])];
      try {
        const res: any = await limited(() =>
          withRetry(
            () =>
              getClient().responses.create(
                { ...baseParams(req), input, text: { format: { type: "json_schema", name: req.schemaName, schema: jsonSchema, strict: true } } } as any,
                { signal: req.signal },
              ),
            { signal: req.signal },
          ),
        );
        usage = addUsage(usage, toUsage(res.usage));
        const raw: string = res.output_text ?? "";
        try {
          const data = req.schema.parse(JSON.parse(raw));
          logger().info({ purpose: req.purpose, model: res.model, ms: Math.round(performance.now() - started), attempt, ...usage }, "ai.generateJSON");
          return { data, usage, model: res.model };
        } catch (parseErr) {
          lastError = (parseErr as Error).message.slice(0, 300);
          // log only the KIND of failure: a JSON.parse message quotes a snippet of the model's output (private content)
          logger().warn({ purpose: req.purpose, attempt, failure: parseErr instanceof SyntaxError ? "invalid JSON" : "schema mismatch" }, "ai.generateJSON malformed output");
        }
      } catch (e) {
        throw toAppError(e, req.model ?? aiEnvConfig().model);
      }
    }
    throw new AppError("internal", "The AI returned malformed structured output.", { purpose: req.purpose });
  }

  async searchWeb(req: WebSearchRequest): Promise<WebSearchResult> {
    const started = performance.now();
    try {
      const res: any = await limited(() =>
        withRetry(
          () =>
            getClient().responses.create(
              { ...baseParams(req), input: req.query, tools: [{ type: "web_search" }], include: ["web_search_call.action.sources"] } as any,
              { signal: req.signal },
            ),
          { retries: 2, baseMs: 600, signal: req.signal },
        ),
      );
      const findings: string = res.output_text ?? "";
      const byUrl = new Map<string, WebSource>();
      const queriesRun: string[] = [];
      for (const out of res.output ?? []) {
        if (out.type === "web_search_call") {
          if (out.action?.query) queriesRun.push(out.action.query);
          for (const s of out.action?.sources ?? []) {
            if (!s?.url || !isHttpUrl(s.url)) continue;
            const url = cleanUrl(s.url);
            if (!byUrl.has(url)) byUrl.set(url, { url, title: s.title ?? hostOf(s.url), domain: hostOf(s.url), query: req.query, cited: false });
          }
        }
      }
      for (const out of res.output ?? []) {
        if (out.type !== "message") continue;
        for (const part of out.content ?? []) {
          for (const a of part.annotations ?? []) {
            if (a.type !== "url_citation" || !a.url || !isHttpUrl(a.url)) continue;
            const url = cleanUrl(a.url);
            const prev = byUrl.get(url);
            byUrl.set(url, {
              url,
              title: a.title && a.title !== hostOf(a.url) ? a.title : prev?.title ?? hostOf(a.url),
              domain: hostOf(a.url),
              query: req.query,
              cited: true,
              snippet: prev?.snippet ?? sentenceAround(findings, a.start_index ?? 0),
            });
          }
        }
      }
      const usage = toUsage(res.usage);
      logger().info({ purpose: req.purpose ?? "search_web", model: res.model, ms: Math.round(performance.now() - started), sources: byUrl.size, ...usage }, "ai.searchWeb");
      return { findings, sources: [...byUrl.values()], queriesRun, usage, model: res.model };
    } catch (e) {
      const err = toAppError(e, req.model ?? aiEnvConfig().model);
      // A failed search is a *web* failure, distinct from the AI being unreachable for chat.
      throw err.code === "ai_unavailable" || err.code === "ai_rate_limited" ? new AppError("web_search_unavailable", "Web search is unavailable right now.", err.details) : err;
    }
  }

  async *stream(req: StreamRequest): AsyncGenerator<StreamEvent> {
    const started = performance.now();
    const maxRounds = req.maxToolRounds ?? 6;
    const tools: any[] = [];
    for (const t of req.tools ?? []) tools.push({ type: "function", name: t.name, description: t.description, parameters: t.parameters, strict: false });
    if (req.webSearch) tools.push({ type: "web_search" });

    const items: any[] = inputItems(req.input) as any[];
    let fullText = "";
    let usage: Usage = {};
    let model = req.model ?? aiEnvConfig().model;
    const seenSources = new Map<string, WebSource>();
    let currentQuery: string | undefined;
    let incomplete: string | undefined;
    let refusal = false;

    const emitSources = function* (sources: WebSource[]): Generator<StreamEvent> {
      const fresh: WebSource[] = [];
      for (const s of sources) {
        const prev = seenSources.get(s.url);
        // re-emit a previously-consulted source once it turns out to be cited (with its real title)
        if (!prev || (s.cited && !prev.cited)) {
          seenSources.set(s.url, s);
          fresh.push(s);
        }
      }
      if (fresh.length) yield { type: "web_sources", sources: fresh };
    };

    for (let round = 0; round < maxRounds; round++) {
      let events: AsyncIterable<any>;
      try {
        events = (await withRetry(
          () =>
            getClient().responses.create(
              {
                ...baseParams(req),
                input: items,
                stream: true,
                ...(tools.length ? { tools } : {}),
                include: ["reasoning.encrypted_content", ...(req.webSearch ? ["web_search_call.action.sources"] : [])],
              } as any,
              { signal: req.signal },
            ),
          { signal: req.signal },
        )) as unknown as AsyncIterable<any>;
      } catch (e) {
        throw toAppError(e, req.model ?? aiEnvConfig().model);
      }

      const calls: ToolCallRequest[] = [];
      let outputItems: any[] = [];
      try {
        const guarded = withIdleTimeout(events, Math.max(1, env().AI_STREAM_IDLE_SECONDS) * 1000, () => (events as any)?.controller?.abort?.());
        for await (const ev of guarded) {
          switch (ev.type) {
            case "response.output_text.delta":
              fullText += ev.delta;
              yield { type: "text_delta", text: ev.delta };
              break;
            case "response.refusal.delta":
              // A policy refusal is shown to the user like any answer (otherwise they would see an empty reply).
              refusal = true;
              fullText += ev.delta;
              yield { type: "text_delta", text: ev.delta };
              break;
            case "response.web_search_call.searching":
              yield { type: "web_search", status: "searching", query: currentQuery };
              break;
            case "response.output_item.done": {
              const item = ev.item;
              if (item.type === "web_search_call") {
                currentQuery = item.action?.query ?? currentQuery;
                yield { type: "web_search", status: "completed", query: item.action?.query };
                const srcs: WebSource[] = (item.action?.sources ?? [])
                  .filter((s: any) => s?.url && cleanUrl(s.url))
                  .map((s: any) => ({ url: cleanUrl(s.url), title: s.title ?? hostOf(s.url), domain: hostOf(s.url), query: item.action?.query }));
                yield* emitSources(srcs);
              } else if (item.type === "function_call") {
                calls.push({ id: item.call_id, name: item.name, rawArguments: item.arguments ?? "{}" });
              }
              break;
            }
            case "response.completed":
              outputItems = ev.response.output ?? [];
              usage = addUsage(usage, toUsage(ev.response.usage));
              model = ev.response.model ?? model;
              break;
            case "response.failed":
              throw new AppError("ai_unavailable", AI_UNAVAILABLE_MESSAGE, { detail: ev.response?.error?.message });
            case "response.incomplete":
              outputItems = ev.response?.output ?? [];
              usage = addUsage(usage, toUsage(ev.response?.usage));
              incomplete = ev.response?.incomplete_details?.reason ?? "incomplete";
              break;
            case "error":
              throw new AppError("ai_unavailable", AI_UNAVAILABLE_MESSAGE, { detail: ev.message });
          }
        }
      } catch (e) {
        throw toAppError(e, req.model ?? aiEnvConfig().model);
      }

      // Cited web sources (url_citation annotations) — these are the ones the answer actually relies on.
      const cited: WebSource[] = [];
      for (const out of outputItems) {
        if (out.type !== "message") continue;
        for (const part of out.content ?? []) {
          for (const a of part.annotations ?? []) {
            if (a.type === "url_citation" && a.url && cleanUrl(a.url)) cited.push({ url: cleanUrl(a.url), title: a.title ?? hostOf(a.url), domain: hostOf(a.url), query: currentQuery, cited: true });
          }
        }
      }
      yield* emitSources(cited);

      if (calls.length === 0 || !req.executeTool) break;

      items.push(...outputItems);
      const exec = req.executeTool;
      incomplete = undefined; // a tool round follows; only the final round's status matters
      for (const c of calls) yield { type: "tool_start", id: c.id, name: c.name, rawArguments: c.rawArguments };
      const results = await Promise.all(
        calls.map(async (c) => {
          const t0 = performance.now();
          try {
            const r = await exec(c);
            return { c, ...r, latencyMs: Math.round(performance.now() - t0) };
          } catch (e) {
            return { c, ok: false, output: JSON.stringify({ error: (e as Error).message }), summary: (e as Error).message, latencyMs: Math.round(performance.now() - t0) };
          }
        }),
      );
      for (const r of results) {
        yield { type: "tool_end", id: r.c.id, name: r.c.name, ok: r.ok, summary: r.summary, latencyMs: r.latencyMs };
        items.push({ type: "function_call_output", call_id: r.c.id, output: r.output });
      }
    }

    logger().info({ purpose: req.purpose ?? "chat", model, ms: Math.round(performance.now() - started), ...usage }, "ai.stream");
    yield { type: "completed", text: fullText, usage, model, ...(incomplete ? { incomplete } : {}), ...(refusal ? { refusal: true } : {}) };
  }
}
