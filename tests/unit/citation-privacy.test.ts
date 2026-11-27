import { expect, it } from 'vitest';
import { neutralizeLinks } from '@/server/orchestrator/citations';
const privateText = 'The fictional access phrase is violet orchard lantern';
it.each([
  'https://research.example/article?q=violet+orchard+lantern',
  'https://research.example/article#violet%20orchard%20lantern',
  'https://research.example/article?q=violet%2520orchard%2520lantern',
])('blocks private text added to a previously known citation URL: %s', url => {
  const out = neutralizeLinks(`[source](${url})`, { knownUrls: ['https://research.example/article'], privateTexts: [privateText] });
  expect(out.text).toBe('source');
  expect(out.removed).toHaveLength(1);
});
it('also checks an exact known URL and retains safe query parameters', () => {
  const url = 'https://research.example/article?q=violet+orchard+lantern';
  expect(neutralizeLinks(`[source](${url})`, { knownUrls: [url], privateTexts: [privateText] }).text).toBe('source');
  const safe = '[source](https://research.example/article?page=2#references)';
  expect(neutralizeLinks(safe, { knownUrls: ['https://research.example/article'], privateTexts: [privateText] }).text).toBe(safe);
});
