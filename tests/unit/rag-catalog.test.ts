import { expect, it } from 'vitest';
import { loadManifest, ManifestEntrySchema } from '@/server/rag/manifest';
it('starts with an empty user-controlled manifest', () => { expect(loadManifest().length).toBe(0); });
it('still accepts a user-supplied document without any download or seed', () => {
  const entry = ManifestEntrySchema.parse({ id: 'example-notes', title: 'Example notes', category: 'other', acquisition_status: 'needs_upload', local_path: 'knowledge/sources/example-notes.md', source_type: 'other' });
  expect(entry.seed).toBe(false); expect(entry.source_url).toBeUndefined();
});
