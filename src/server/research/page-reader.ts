import { load } from 'cheerio';
import { assertPublicUrl, httpGet, parseRobots, robotsAllows } from '@/server/rag/download';

export function extractPage(html: string, contentType: string, fragment = ''): { title: string; text: string } {
  if (contentType.startsWith('text/plain')) return { title: '', text: html.replace(/\s+/g, ' ').trim().slice(0, 16000) };
  if (!/^(text\/html|application\/xhtml\+xml)/i.test(contentType)) throw Error('HTML/text only');
  const $ = load(html);
  const title = $('title').first().text().trim().slice(0, 200);
  $('script,style,noscript,iframe,svg,form,input,button,nav,header,footer,aside,[hidden],[aria-hidden="true"]').remove();
  let selected: ReturnType<typeof $> = $('main').first().length ? $('main').first() : $('article').first().length ? $('article').first() : $('body');
  if (fragment) {
    let id = ''; try { id = decodeURIComponent(fragment.replace(/^#/, '')); } catch { /* Invalid fragment: use page. */ }
    const anchor = $('[id]').filter((_, el) => $(el).attr('id') === id).first();
    if (anchor.length) selected = anchor.closest('section').length ? anchor.closest('section').first() : anchor;
  }
  selected.find('p,li,h1,h2,h3,h4,br,tr').append('\n');
  return { title, text: selected.text().replace(/[ \t]+/g, ' ').replace(/\n\s*\n/g, '\n').trim().slice(0, 16000) };
}

/** Public pages only; no credentials, JS execution, private mounts or model-supplied headers. */
export async function readPublicPage(raw: string) {
  const deadline = Date.now() + 20000;
  let url = await assertPublicUrl(raw);
  for (let hop = 0; hop <= 3; hop++) {
    if (url.protocol !== 'https:' || url.port && url.port !== '443') throw Error('HTTPS443 only');
    const remaining = () => { const ms = deadline - Date.now(); if (ms <= 0) throw Error('Deadline'); return ms; };
    // Respect explicit robots exclusions; unreachable robots means no known rule.
    const robots = await httpGet(new URL('/robots.txt', url), { maxBytes: 128000, timeoutMs: Math.min(4000, remaining()) }).catch(() => null);
    if (robots && robots.status === 200 && !robotsAllows(parseRobots(robots.body.toString('utf8')), url.pathname + url.search)) throw Error('Robots exclusion');
    const r = await httpGet(url, { maxBytes: 1500000, timeoutMs: remaining(), headers: { Accept: 'text/html,text/plain,application/xhtml+xml', 'Accept-Encoding': 'identity' } });
    if (r.status >= 300 && r.status < 400 && r.headers.location) {
      if (hop === 3) throw Error('Redirect limit');
      url = await assertPublicUrl(new URL(r.headers.location, url).href); continue;
    }
    if (r.status !== 200) throw Error('Page unavailable');
    const page = extractPage(r.body.toString('utf8'), String(r.headers['content-type'] ?? ''), url.hash);
    if (page.text.length < 100) throw Error('Insufficient page text');
    return { ...page, url: url.href, retrievedAt: new Date().toISOString(), truncated: page.text.length === 16000 };
  }
  throw Error('Page unavailable');
}
