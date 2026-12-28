import { expect, it } from 'vitest';
import path from 'node:path';
import { fixtureParagraphs } from '../rag/dropfolder-fixtures';
import { loadManifest } from '@/server/rag/manifest';
import { matchFile } from '@/server/rag/match';

it('generates deterministic synthetic paragraphs without network access', async () => {
  const first = await fixtureParagraphs('sample-fixture', 40000);
  expect(first.join('').length).toBeGreaterThanOrEqual(40000);
  expect(await fixtureParagraphs('sample-fixture', 40000)).toEqual(first);
  expect(new Set(first).size).toBe(first.length);
  expect(await fixtureParagraphs('other-fixture', 40000)).not.toEqual(first);
});
it('keeps the test catalog separate from the empty public manifest and preserves matching invariants', () => {
  const fixtures = loadManifest(path.resolve(__dirname, '../rag/synthetic-manifest.json'));
  expect(fixtures).toHaveLength(15);
  expect(loadManifest(path.resolve(__dirname, '../../knowledge/manifest.yaml'))).toEqual([]);
  const cat = fixtures.map(e => ({...e, author: e.author ?? null, expectedFilename: e.expected_filename}));
  expect(matchFile({stem: 'The Almanac of Marlow - Translator'}, cat)).toMatchObject({kind:'match', id:'almanac-marlow'});
  expect(matchFile({stem: 'scan0042', metaTitle: 'Sample Manual, and Notes on Field Observation', metaAuthor:'Sam Specimenson'}, cat)).toMatchObject({kind:'match', method:'metadata', id:'manual-sample'});
  expect(matchFile({stem: 'Mockley Memos'}, cat).kind).toBe('ambiguous');
});
