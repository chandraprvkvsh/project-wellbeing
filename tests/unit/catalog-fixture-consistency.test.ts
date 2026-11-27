import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadManifest } from '@/server/rag/manifest';

const catalog = loadManifest(path.resolve(__dirname, '../rag/synthetic-manifest.json'));
const files = [
  '../integration/rag-folder-repair.test.ts',
  '../integration/rag-live-management.test.ts',
];

// Inspect literal catalog lookups without executing live suites or importing their hooks.
// Dynamic lookup behavior remains covered by those suites; these checks catch stale fixture IDs.
describe('catalog-backed integration and browser fixtures', () => {
  for (const file of files) {
    const source = fs.readFileSync(path.resolve(__dirname, file), 'utf8');
    it(`${file} only requests IDs present in the synthetic catalog`, () => {
      const ids = new Set<string>();
      for (const match of source.matchAll(/\b(?:entry|breakEntry|breakCatalogueEntry)\(\s*["']([^"']+)["']/g)) ids.add(match[1]);
      for (const match of source.matchAll(/manifest_id\s*=\s*'([^']+)'/g)) ids.add(match[1]);
      // Duplicate-report expectations also name catalog files inside regular expressions.
      for (const match of source.matchAll(/\b([a-z][a-z0-9-]*)\\\.epub/g)) ids.add(match[1]);
      for (const group of source.matchAll(/manifest_id\s+IN\s*\(([^)]+)\)/gi)) {
        for (const match of group[1].matchAll(/'([^']+)'/g)) ids.add(match[1]);
      }
      expect(ids.size).toBeGreaterThan(0);
      expect([...ids].filter(id => !catalog.some(entry => entry.id === id))).toEqual([]);
    });

    if (!file.includes('live-management')) it(`${file} generates documents with matching catalog titles and authors`, () => {
      // Both fixture builders use literal title/author options. Keep missing-author PDF coverage too.
      const documents = [...source.matchAll(/make(?:Epub|Pdf)\([^;]*?\{\s*title:\s*"([^"]+)"(?:,\s*author:\s*"([^"]+)")?/g)];
      expect(documents.length).toBeGreaterThan(0);
      for (const [, title, author] of documents) {
        const entry = catalog.find(entry => entry.title === title);
        expect(entry, `Unknown fixture title: ${title}`).toBeDefined();
        if (author) expect(author).toBe(entry?.author);
      }
    });
  }
});
