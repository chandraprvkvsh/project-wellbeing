import http from 'node:http';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

/** Strict dotenv subset: no shell evaluation, interpolation or unrelated variables. */
/** A private IPv4 literal (10/8, 172.16/12, 192.168/16): the only plain-HTTP target the Jarvis profile may opt into. */
function privateIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (m.slice(1).some(x => Number(x) > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function parseConnection(text, { allowPrivateHttp = false } = {}) {
  const values = {};
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?(REMOTE_BASE_URL|REMOTE_API_KEY)\s*=\s*(?:'([^']*)'|"([^"\\]*)"|([^\s#'"]+))\s*(?:#.*)?$/);
    if (!match || Object.hasOwn(values, match[1])) throw Error('Invalid private connection file');
    values[match[1]] = match[2] ?? match[3] ?? match[4];
  }
  const url = new URL(values.REMOTE_BASE_URL);
  // This destination is configured by the operator, never by a model or web page.
  const lanHttp = allowPrivateHttp && url.protocol === 'http:' && privateIPv4(url.hostname);
  if ((url.protocol !== 'https:' && !lanHttp) || url.username || url.password || url.search || url.hash || !url.pathname.replace(/\/$/, '').endsWith('/v1')) throw Error('Expected an HTTPS model endpoint ending in /v1');
  if (!values.REMOTE_API_KEY || /[\r\n\x00]/.test(values.REMOTE_API_KEY) || values.REMOTE_API_KEY.length > 512) throw Error('Invalid private API key');
  return { baseURL: url.href.replace(/\/$/, ''), apiKey: values.REMOTE_API_KEY };
}

/** No host port; only this container can read the credential file or access inference egress. */
export function createRelay(load, upstream = fetch, { model, maxOutputTokens = 4096 } = {}) {
  if (!model || !/^[a-zA-Z0-9_.:/-]{1,150}$/.test(model)) throw Error('Set an explicit compatible model ID');
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 16384) throw Error('Invalid output limit');
  const json = (res, status, code) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ error: { message: 'Configured model request failed.', code } })); };
  return http.createServer(async (req, res) => {
    const allowed = (req.url === '/v1/models' && req.method === 'GET') || (req.url === '/v1/chat/completions' && req.method === 'POST');
    if (!allowed) { req.resume(); return json(res, 403, 'forbidden'); }
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const settings = load();
      let body;
      if (req.method === 'POST') {
        const chunks = []; let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 4 * 1024 ** 2) { req.resume(); return json(res, 413, 'request_too_large'); }
          chunks.push(chunk);
        }
        let parsed;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { return json(res, 400, 'invalid_request_error'); }
        if (!parsed || parsed.model !== model || !Array.isArray(parsed.messages)) return json(res, 400, 'invalid_request_error');
        const requested = parsed.max_tokens ?? maxOutputTokens;
        if (!Number.isInteger(requested) || requested < 1) return json(res, 400, 'invalid_request_error');
        const { reasoning, reasoning_effort, plugins, ...safe } = parsed;
        body = JSON.stringify({ ...safe, max_tokens: Math.min(requested, maxOutputTokens) });
      }
      const response = await upstream(settings.baseURL + (req.method === 'GET' ? '/models' : '/chat/completions'), {
        method: req.method, redirect: 'error',
        headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json' },
        ...(body ? { body } : {}), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]),
      });
      if (!response.ok) {
        let code = response.status === 401 ? 'invalid_api_key' : 'upstream_error';
        if (response.status === 400) {
          const data = await response.json().catch(() => ({}));
          if (data?.error?.code === 'context_length_exceeded') code = 'context_length_exceeded';
        }
        await response.body?.cancel().catch(() => {});
        return json(res, [400, 401, 403, 404, 413, 429].includes(response.status) ? response.status : 502, code);
      }
      res.writeHead(200, { 'content-type': response.headers.get('content-type')?.includes('text/event-stream') ? 'text/event-stream' : 'application/json', 'cache-control': 'no-store' });
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } catch {
      if (!res.headersSent) json(res, 502, 'upstream_unavailable');
      else res.destroy();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.env.REMOTE_ENV_FILE ?? '/run/secrets/remote_model';
  // Jarvis profile (compose.jarvis.yml): a LAN model over plain HTTP, only with this explicit opt-in.
  const allowPrivateHttp = process.env.RELAY_ALLOW_PRIVATE_HTTP === '1';
  const load = () => parseConnection(fs.readFileSync(file, 'utf8'), { allowPrivateHttp });
  try {
    load();
    const server = createRelay(load, fetch, { model: process.env.REMOTE_MODEL, maxOutputTokens: Number(process.env.REMOTE_MAX_OUTPUT_TOKENS ?? 4096) });
    server.on('error', () => { console.error('Remote model relay failed.'); process.exitCode = 1; });
    server.listen(8080, '0.0.0.0');
  } catch { console.error('Check the private remote model connection file.'); process.exitCode = 1; }
}
