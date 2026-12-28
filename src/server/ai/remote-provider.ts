import OpenAI from 'openai';
import pLimit from 'p-limit';
import { abortable } from '@/server/util/abort';
import { env } from '@/server/config';
import { AppError } from '@/server/errors';
import { aiEnvConfig } from './config';
import { classifyAiError } from './errors';
import { OpenRouterProvider } from './openrouter-provider';
import { searxngSearch } from '@/server/research/searxng';
import type { CommonRequest, StreamRequest, WebSearchRequest, TextRequest, TextResult } from './provider';

/** Generic Chat Completions protocol for a user-configured local or hosted endpoint. */
export class RemoteProvider extends OpenRouterProvider {
  readonly name = 'remote';
  protected client(): OpenAI {
    const config = aiEnvConfig();
    if (env().SECURE_MODE && config.baseURL !== 'http://remote-model-relay:8080/v1') {
      throw new AppError('bad_request', 'Remote inference requires the fixed private model relay.');
    }
    if (!config.model || !config.baseURL || !config.apiKey) throw new AppError('ai_not_configured', 'Set REMOTE_BASE_URL, REMOTE_MODEL and REMOTE_API_KEY for your compatible endpoint.');
    const url = new URL(config.baseURL);
    if (url.username || url.password || url.search || url.hash || !['http:', 'https:'].includes(url.protocol)) throw new AppError('bad_request', 'Use an HTTP(S) provider URL without embedded credentials, query or fragment.');
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]', 'host.docker.internal', 'remote-model-relay'].includes(url.hostname)) throw new AppError('bad_request', 'Hosted providers require HTTPS; HTTP is limited to local inference.');
    return new OpenAI({ apiKey: config.apiKey, baseURL: config.baseURL, maxRetries: 0, timeout: 600000 });
  }
  protected parameters(req: CommonRequest): Record<string, unknown> {
    return { model: env().REMOTE_MODEL, max_tokens: Math.min(req.maxOutputTokens ?? env().REMOTE_MAX_OUTPUT_TOKENS, env().REMOTE_MAX_OUTPUT_TOKENS) };
  }
  protected mapError(error: unknown): AppError {
    if (error instanceof AppError) return error;
    const mapped = classifyAiError(error, { model: env().REMOTE_MODEL });
    return new AppError(mapped.code, mapped.code === 'ai_auth_failed'
      ? 'The self-hosted endpoint rejected the API key. Check REMOTE_API_KEY in your private environment configuration.'
      : mapped.code === 'ai_context_too_long' ? 'The self-hosted model context is full. Summarize older conversation and retry.'
      : 'The self-hosted model could not complete this request. Check the host URL and model service.');
  }
  private utilityQueue = pLimit(1);
  /** Stream from the compatible endpoint even for JSON extraction; collect only inside the private app. */
  async generateText(req: TextRequest): Promise<TextResult> {
    return abortable(this.utilityQueue(async () => {
      req.signal?.throwIfAborted();
      const input = typeof req.input === 'string' ? [{ role: 'user' as const, content: req.input }] : req.input;
      let result: TextResult | undefined;
      for await (const event of super.stream({ ...req, input, tools: [], webSearch: false, maxToolRounds: 1 })) {
        if (event.type === 'completed') {
          if (event.incomplete) throw new AppError('ai_unavailable', 'The model reached its output limit. Split this story into smaller passages.');
          if (!event.text.trim()) throw new AppError('ai_empty_response', 'The model returned no answer. Please retry.');
          result = { text: event.text, model: event.model, usage: event.usage };
        }
      }
      if (!result) throw new AppError('ai_unavailable', 'The model connection ended before completing the response.');
      return result;
    }), req.signal);
  }
  searchWeb(req: WebSearchRequest) { return searxngSearch(req); }
  async *stream(req: StreamRequest) {
    // Hosted search plugins are not part of the remote gateway protocol.
    yield* super.stream({ ...req, model: env().REMOTE_MODEL, webSearch: false });
  }
}
