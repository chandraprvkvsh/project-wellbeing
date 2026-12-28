"use client";
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { Button } from '@/components/ui';

export function OriginalStory({ batchId }: { batchId: string }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return <div className="mt-2">
    <Button size="sm" variant="ghost" loading={busy} onClick={async () => {
      if (text !== null) { setText(null); return; }
      setBusy(true); setError('');
      try { setText((await api.get<{ text: string }>(`/api/context/narratives/${batchId}`)).text); }
      catch (e) { setError(errorMessage(e)); }
      finally { setBusy(false); }
    }}>{text === null ? 'View original story' : 'Hide original story'}</Button>
    {error && <p role="alert" className="mt-2 text-sm">{error}</p>}
    {text !== null && <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-lg border border-line p-4 font-sans text-sm">{text}</pre>}
  </div>;
}
export function StoryArchive() {
  const [stories, setStories] = useState<Array<{ batchId: string; createdAt: string; characters: number }> | null>(null);
  const [error, setError] = useState('');
  return <section className="my-6 rounded-xl border border-line p-4">
    <h3 className="font-display text-lg">Original stories</h3>
    <p className="mt-1 text-sm text-ink-soft">Your submitted stories are kept separately from approved facts, including after a backup is restored.</p>
    <Button size="sm" variant="ghost" onClick={async () => {
      if (stories !== null) { setStories(null); return; }
      setError('');
      try { setStories((await api.get<{ stories: NonNullable<typeof stories> }>('/api/context/narratives')).stories); }
      catch (e) { setError(errorMessage(e)); }
    }}>{stories === null ? 'Browse saved stories' : 'Hide saved stories'}</Button>
    {error && <p role="alert">{error}</p>}
    {stories?.length === 0 && <p className="mt-2 text-sm">No original stories saved yet.</p>}
    {stories && stories.length > 0 && <ul className="mt-3 space-y-3">{stories.map(s => <li key={s.batchId}>
      <p className="text-sm">{new Date(s.createdAt).toLocaleString()} · {s.characters.toLocaleString()} characters</p>
      <OriginalStory batchId={s.batchId} />
    </li>)}</ul>}
  </section>;
}
