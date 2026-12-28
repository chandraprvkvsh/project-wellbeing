import { afterEach, expect, it, vi } from 'vitest';
import { resetEnvCache } from '@/server/config';
import { searxngSearch } from '@/server/research/searxng';
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); resetEnvCache(); });
it('attributes redirected page text to its final domain rather than the original search identity', async () => {
  vi.stubEnv('WEB_SEARCH_ENABLED','true'); vi.stubEnv('SEARXNG_URL','http://searxng:8080'); vi.stubEnv('RESEARCH_READER_URL','http://reader:8090'); resetEnvCache();
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => new Response(JSON.stringify(String(url).includes('/read')
    ? {url:'https://example.org/final',text:'A factual passage about Python TaskGroup. '.repeat(10),retrievedAt:'2026-10-27T00:00:00Z'}
    : {results:[{url:'https://docs.python.org/redirect',title:'Python TaskGroup',content:'Python TaskGroup docs'}]}),{status:200})));
  const r=await searxngSearch({query:'Python TaskGroup'});
  expect(r.sources[0]).toMatchObject({url:'https://example.org/final',domain:'example.org',retrieval:'page'});
  expect(r.findings).not.toContain('docs.python.org');
});
