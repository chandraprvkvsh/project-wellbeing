import { env } from "@/server/config";
import { AppError } from "@/server/errors";
import type { WebSource } from "@/shared/types";
import type { WebSearchRequest } from "@/server/ai/provider";
import { assessSource } from './quality';

// Search engines sometimes return blocked/challenge pages or off-topic snippets. Keyword overlap
// is a conservative relevance gate, not proof that a source is correct or a privacy anonymizer.
const SEARCH_STOP = new Set('how does do can could should would will what which when where why is are was were the a an to of in on for and or with from by about help helps general research latest current recent best information contribute please provide sourced source sources official reputable including include give tell explain summarize summary find any some also like want need know using use make much many more most very really just then than that this these those their there them they you your it its be been being have has had not no yes say says said let lets try tips ideas way ways thing things'.split(' '));
export function searchTerms(query: string): string[] {
  return [...new Set((query.toLowerCase().match(/\p{L}[\p{L}\p{N}-]{2,}/gu) ?? []).filter(w => !SEARCH_STOP.has(w)))].slice(0, 16);
}
/** Short, topical web queries: the leading meaningful terms first (up to 6), then a tighter version (first 3).
 *  Real search engines return junk for 16-keyword strings or for the trailing filler of a question. */
export function searchQueries(terms: string[]): string[] {
  if (!terms.length) return [];
  const first = terms.slice(0, 6).join(' ');
  return terms.length > 4 ? [...new Set([first, terms.slice(0, 3).join(' ')])] : [first];
}
/** Words that change what a search means; they stay in the QUERY even though the relevance gate ignores them. */
const QUERY_KEEP = new Set(['not', 'no', 'yes', 'use', 'using', 'more', 'most', 'many', 'much']);
/** Terms for the query sent to the engine: filler words are dropped, but negations, two-letter terms (uk, vs) and
 *  numbers or dosages (2024, 400mg) are kept, because dropping them changes the meaning of the search. */
export function queryTerms(query: string): string[] {
  const words = query.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]*/gu) ?? [];
  return [...new Set(words.filter(w => (w.length >= 2 || /\d/.test(w)) && (!SEARCH_STOP.has(w) || QUERY_KEEP.has(w))))].slice(0, 16);
}
function relevance(result: any, terms: string[]): number {
  const text = `${result.title ?? ''} ${result.content ?? ''} ${result.url ?? ''}`.toLowerCase();
  return terms.filter(t => text.includes(t) || (t.length > 5 && t.endsWith('ing') && text.includes(t.slice(0, -3))) || (t.endsWith('s') && text.includes(t.slice(0, -1)))).length;
}
export async function searxngSearch(req: WebSearchRequest) {
    if (!env().WEB_SEARCH_ENABLED) throw new AppError('web_search_unavailable', 'Web research is disabled.');
    const base = new URL(env().SEARXNG_URL);
    if (!['searxng', 'localhost', '127.0.0.1', '[::1]'].includes(base.hostname) || base.protocol !== 'http:' || base.username || base.password) throw new AppError('web_search_unavailable', 'Configure a local SearXNG instance.');
    const terms = searchTerms(req.query);
    if (!terms.length) throw new AppError('web_search_unavailable', 'Use a specific public research topic.');
    const url = new URL('/search', base); url.searchParams.set('format', 'json'); url.searchParams.set('categories', 'general');
    const queriesRun: string[] = [];
    try {
      for (const query of searchQueries(queryTerms(req.query))) {
      queriesRun.push(query); url.searchParams.set('q', query.slice(0, 400));
      const res = await fetch(url, { signal: req.signal ? AbortSignal.any([req.signal, AbortSignal.timeout(25000)]) : AbortSignal.timeout(25000), redirect: 'error' });
      if (!res.ok) throw new Error('search unavailable');
      const raw = await res.text();
      if (raw.length > 2_000_000) throw new Error('search oversized');
      const json = JSON.parse(raw);
      const sources: WebSource[] = [];
      for (const r of (json.results ?? []).slice(0, 50).filter((r: any) => relevance(r, terms) >= Math.min(2, terms.length)).sort((a: any, b: any) => relevance(b, terms) - relevance(a, terms)).slice(0, 8)) {
        try {
          const u = new URL(r.url);
          if (u.protocol !== 'https:' || u.username || u.password) continue;
          sources.push({ url: u.href, title: String(r.title ?? u.hostname).slice(0, 200), domain: u.hostname, snippet: String(r.content ?? '').slice(0, 900), query: req.query, cited: true });
        } catch { /* Ignore invalid search records. No arbitrary URL fetching. */ }
      }
      if (!sources.length) continue;
      const reader = env().RESEARCH_READER_URL;
      sources.sort((a, b) => assessSource(b.url).quality - assessSource(a.url).quality);
      if (reader) {
        // Only search-result URLs are submitted. The reader has no vault or model credentials.
        if (reader !== 'http://reader:8090') throw Error('Invalid reader');
        await Promise.all(sources.slice(0, 4).map(async source => {
          try {
            const r = await fetch(reader + '/read', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: source.url }), redirect: 'error', signal: req.signal ? AbortSignal.any([req.signal, AbortSignal.timeout(22000)]) : AbortSignal.timeout(22000) });
            if (!r.ok) throw Error('Reader unavailable');
            const page = await r.json();
            if (typeof page.text !== 'string' || page.text.length < 100) throw Error('Empty page');
            const finalUrl = new URL(page.url);
            if (finalUrl.protocol !== 'https:' || finalUrl.username || finalUrl.password) throw Error('Invalid page URL');
            source.url = finalUrl.href; source.domain = finalUrl.hostname;
            source.snippet = page.text.slice(0, 12000); source.retrieval = 'page'; source.retrievedAt = page.retrievedAt;
          } catch { source.retrieval = 'snippet'; }
        }));
      }
      for (const s of sources) s.retrieval ??= 'snippet';
      return { findings: sources.map(s => `[${s.title}](${s.url})\nRetrieval: ${s.retrieval}; ${s.retrieval === 'snippet' ? 'search excerpt only, full page not verified' : 'bounded public page text'}\n${s.snippet}`).join('\n\n'), sources, queriesRun, usage: {}, model: 'SearXNG + bounded public-page reader' };
      }
      throw new Error('no relevant results');
    } catch { throw new AppError('web_search_unavailable', 'Local web search returned no usable results. Search engines may be unavailable; current facts were not verified.'); }
  }
