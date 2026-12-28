import http from 'node:http';
import { readPublicPage } from '../src/server/research/page-reader';
let active = 0;
const server = http.createServer(async (req, res) => {
  const reply = (status: number, data: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); };
  if (req.method !== 'POST' || req.url !== '/read') return reply(404, { error: 'Not found' });
  if (active >= 4) return reply(429, { error: 'Reader busy' });
  active++;
  try {
    let size = 0; const chunks: Buffer[] = [];
    for await (const b of req) { size += b.length; if (size > 4096) throw Error('Request too large'); chunks.push(b); }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (typeof data.url !== 'string' || data.url.length > 2048 || Object.keys(data).length !== 1) throw Error('Invalid request');
    reply(200, await readPublicPage(data.url));
  } catch { reply(422, { error: 'Public page unavailable; use the search snippet with caution.' }); }
  finally { active--; }
});
server.requestTimeout = 25000;
server.headersTimeout = 5000;
server.listen(8090, '0.0.0.0');
