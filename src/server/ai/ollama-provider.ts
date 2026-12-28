import { searxngSearch } from "@/server/research/searxng";
export { searchTerms } from "@/server/research/searxng";
import pLimit from "p-limit";
import { z } from "zod";
import { env } from "@/server/config";
import { AppError } from "@/server/errors";
import type { WebSource } from "@/shared/types";
import type { AIProvider, CommonRequest, TextRequest, JsonRequest, StreamRequest, StreamEvent, WebSearchRequest, Usage } from "./provider";

// Native Ollama API: schema-constrained JSON, local tools, no SDK/cloud fallback.
export function localOllamaUrl(): string {
  const url = new URL(env().OLLAMA_BASE_URL);
  if (!['localhost', '127.0.0.1', '[::1]', 'ollama', 'host.docker.internal'].includes(url.hostname) || url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/') {
    throw new AppError('bad_request', 'Ollama must use an approved local HTTP endpoint without credentials or a path.');
  }
  return url.origin;
}
export function localModel(model: string): string {
  if (!/^[a-zA-Z0-9_.:/-]{1,150}$/.test(model) || /cloud/i.test(model) || model.includes('/')) throw new AppError('bad_request', 'Choose a locally installed Ollama model tag; cloud models are disabled.');
  return model;
}
const messages = (req: TextRequest): any[] => [
  ...(req.instructions ? [{ role: 'system', content: req.instructions }] : []),
  ...(typeof req.input === 'string' ? [{ role: 'user', content: req.input }] : req.input.map(m => ({ ...m, role: m.role === 'developer' ? 'system' : m.role }))),
];
const usage = (r: any): Usage => ({ inputTokens: r.prompt_eval_count, outputTokens: r.eval_count });
const safeError = (e: unknown): AppError => e instanceof AppError ? e : new AppError('ai_unavailable', 'The local Ollama request failed. Check the local service and installed model. No cloud fallback was used.');

export class OllamaProvider implements AIProvider {
  readonly name = 'ollama';
  private queue = pLimit(1); // Small GPUs cannot safely run several inference jobs together.
  private body(req: CommonRequest, items: any[], extra = {}) {
    const model = localModel(req.model ?? env().OLLAMA_MODEL);
    // Approximate UTF-8 budget, not a tokenizer guarantee. Reserve output plus chat/template framing.
    const output = Math.min(req.maxOutputTokens ?? 2048, 3072);
    const estimatedInput = Math.ceil(Buffer.byteLength(JSON.stringify(items) + JSON.stringify(extra), 'utf8') / 3);
    const tooLarge = env().OLLAMA_NUM_CTX >= 32768
      ? estimatedInput + output + 1024 > env().OLLAMA_NUM_CTX
      : JSON.stringify(items).length + JSON.stringify(extra).length > env().OLLAMA_NUM_CTX * 3;
    // Keep the legacy tiny-model guard; its much smaller output/context trade-off is separately tuned.
    if (tooLarge) throw new AppError('ai_context_too_long', 'This request exceeds the estimated local context budget. Shorten it or raise OLLAMA_NUM_CTX if memory permits.');
    return { model, messages: items, think: false, keep_alive: '2m', options: { num_ctx: env().OLLAMA_NUM_CTX, num_predict: output, temperature: 0.2 }, ...extra };
  }
  private async request(req: CommonRequest, items: any[], extra = {}): Promise<any> {
    return this.queue(async () => {
      try {
        const timeout = AbortSignal.timeout(env().OLLAMA_REQUEST_TIMEOUT_MS);
        const res = await fetch(`${localOllamaUrl()}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(this.body(req, items, { stream: false, ...extra })), signal: req.signal ? AbortSignal.any([req.signal, timeout]) : timeout });
        if (!res.ok) throw new AppError(res.status === 404 ? 'ai_model_unavailable' : 'ai_unavailable', 'Ollama could not answer. Check the installed local model and available memory.');
        const raw = await res.text();
        if (raw.length > 1_000_000) throw new AppError('ai_unavailable', 'The local model exceeded the response limit.');
        const r = JSON.parse(raw);
        if (r.error || !r.done) throw new AppError('ai_unavailable', 'Ollama did not complete the response.');
        if (r.done_reason === 'length') throw new AppError('ai_unavailable', 'The local model reached its output limit. Try a shorter request.');
        return r;
      } catch(e) { throw safeError(e); }
    });
  }
  private async *requestStream(req: CommonRequest, items: any[], extra = {}): AsyncGenerator<any> {
    // Keep the inference slot until consumption ends, including cancellation/early return.
    let acquired!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { acquired = resolve; });
    const held = this.queue(async () => {
      await new Promise<void>(resolve => { release = resolve; acquired(); });
    });
    await ready;
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const timeout = AbortSignal.timeout(env().OLLAMA_REQUEST_TIMEOUT_MS);
      const signal = AbortSignal.any([controller.signal, timeout, ...(req.signal ? [req.signal] : [])]);
      signal.throwIfAborted();
      const res = await fetch(`${localOllamaUrl()}/api/chat`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(this.body(req, items, { stream: true, ...extra })), signal,
      });
      if (!res.ok) throw new AppError(res.status === 404 ? 'ai_model_unavailable' : 'ai_unavailable', 'Ollama could not answer. Check the installed local model and available memory.');
      if (!res.body) throw new AppError('ai_unavailable', 'The local model returned no stream.');
      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let pending = '', bytes = 0, completed = false;
      for (;;) {
        const chunk = await reader.read();
        bytes += chunk.value?.byteLength ?? 0;
        if (bytes > 1_000_000) throw new AppError('ai_unavailable', 'The local model exceeded the response limit.');
        pending += decoder.decode(chunk.value, { stream: !chunk.done });
        if (chunk.done && pending.trim()) pending += '\n';
        let end: number;
        while ((end = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, end); pending = pending.slice(end + 1);
          if (!line.trim()) continue;
          const event = JSON.parse(line);
          if (event.error) throw new AppError('ai_unavailable', 'The local model stopped unexpectedly.');
          yield event;
          if (event.done === true) { completed = true; break; }
        }
        if (completed || chunk.done) break;
      }
      if (!completed) throw new AppError('ai_unavailable', 'Ollama did not complete the response.');
    } catch (e) { throw safeError(e); }
    finally {
      controller.abort();
      await reader?.cancel().catch(() => undefined);
      release(); await held;
    }
  }
  async generateText(req: TextRequest) {
    const r = await this.request(req, messages(req));
    if (!r.message?.content?.trim()) throw new AppError('ai_empty_response', 'The local model returned no answer.');
    return { text: r.message.content as string, usage: usage(r), model: r.model as string };
  }
  async generateJSON<T>(req: JsonRequest<T>) {
    const schema = z.toJSONSchema(req.schema, { target: 'draft-7' });
    let total: Usage = { inputTokens: 0, outputTokens: 0 };
    for (let i = 0; i < 2; i++) {
      const r = await this.request(req, messages({ ...req, instructions: `${req.instructions ?? ''}\nReturn only JSON matching the supplied schema. Use exact types and enum values.${i ? ' Check every required property; the previous answer failed validation.' : ''}` }), { format: schema });
      total.inputTokens! += r.prompt_eval_count ?? 0; total.outputTokens! += r.eval_count ?? 0;
      try { return { data: req.schema.parse(JSON.parse(r.message?.content)), usage: total, model: String(r.model) }; } catch { /* Never echo private malformed output. */ }
    }
    throw new AppError('ai_unavailable', 'The small local model could not produce valid structured data after two attempts.');
  }
  async searchWeb(req: WebSearchRequest) { return searxngSearch(req); }
  async *stream(req: StreamRequest): AsyncGenerator<StreamEvent> {
    const items = messages(req);
    const tools = (req.tools ?? []).map(t => ({ type: 'function', function: { ...t, description: t.description.slice(0, 240) } }));
    const rounds = Math.min(6, Math.max(1, req.maxToolRounds ?? 4));
    let text = '', total: Usage = { inputTokens: 0, outputTokens: 0 };
    for (let round = 0; round < rounds; round++) {
      if (req.signal?.aborted) throw new AppError('bad_request', 'Request cancelled.');
      let r: any, content = '';
      const calls: any[] = [];
      for await (const chunk of this.requestStream(req, items, round < rounds - 1 && tools.length ? { tools } : {})) {
        r = chunk;
        const delta = String(chunk.message?.content ?? '');
        if (delta) { content += delta; text += delta; yield { type: 'text_delta', text: delta }; }
        calls.push(...(chunk.message?.tool_calls ?? []));
        if (calls.length > 8) throw new AppError('ai_unavailable', 'The local model exceeded the tool call limit.');
      }
      total.inputTokens! += r.prompt_eval_count ?? 0; total.outputTokens! += r.eval_count ?? 0;
      if (r.done_reason === 'length') {
        if (!text.trim()) throw new AppError('ai_empty_response', 'The local model returned no answer.');
        yield { type: 'completed', text, model: String(r.model), usage: total, incomplete: 'max_output_tokens' }; return;
      }
      if (!calls.length) {
        if (!text.trim()) throw new AppError('ai_empty_response', 'The local model returned no answer.');
        yield { type: 'completed', text, model: String(r.model), usage: total }; return;
      }
      if (!req.executeTool || round === rounds - 1 || calls.length > 8) throw new AppError('ai_unavailable', 'The local model could not complete its tool workflow.');
      items.push({ role: 'assistant', content, tool_calls: calls });
      for (let index = 0; index < calls.length; index++) {
        const c = calls[index];
        const call = { id: `local_${round}_${index}`, name: String(c.function?.name ?? ''), rawArguments: JSON.stringify(c.function?.arguments ?? {}) };
        if (call.rawArguments.length > 64000) throw new AppError('ai_unavailable', 'The local model exceeded the tool argument limit.');
        yield { type: 'tool_start', ...call };
        const start = performance.now();
        let result = { ok: false, output: JSON.stringify({ error: 'Unknown tool' }), summary: 'Unknown tool' };
        if ((req.tools ?? []).some(t => t.name === call.name)) {
          try { const out = await req.executeTool(call); result = { ...out, summary: out.summary ?? call.name }; }
          catch { result = { ok: false, output: JSON.stringify({ error: 'Tool failed' }), summary: 'Tool failed' }; }
        }
        yield { type: 'tool_end', id: call.id, name: call.name, ok: result.ok, summary: result.summary, latencyMs: Math.round(performance.now() - start) };
        items.push({ role: 'tool', tool_name: call.name, content: result.output.slice(0, 12000) });
      }
    }
    throw new AppError('ai_unavailable', 'The local model exceeded the tool-round limit.');
  }
}
