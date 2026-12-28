"use client";
import { useEffect, useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { Button, Card, inputCls } from '@/components/ui';

export function ProviderKey() {
  const [status, setStatus] = useState<{ available: boolean; configured: boolean; provider?: string }>();
  const [key, setKey] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.get<{ available: boolean; configured: boolean; provider?: string }>('/api/settings/provider').then(setStatus).catch(() => setMessage('Provider configuration is unavailable.')); }, []);
  if (status?.provider === 'remote') return <Card className="space-y-3 p-5">
    <h3 className="text-sm font-medium">Self-hosted model access</h3>
    <p className="text-sm text-ink-soft">Messages and selected context are sent to the configured compatible endpoint. Hosted endpoints require HTTPS. Standard storage is not encrypted by this app; the optional secure stack encrypts storage while locked. Connection settings are managed by this deployment.</p>
  </Card>;
  if (!status?.available) return null;
  return <Card className="space-y-3 p-5">
    <h3 className="text-sm font-medium">OpenRouter API access</h3>
    <p className="text-sm text-ink-soft">API mode sends your messages and selected personal context to OpenRouter and its model provider. Locking protects saved data in this vault; it cannot erase provider copies. Use the local profile for local inference.</p>
    <p className="text-xs text-ink-faint">{status.configured ? 'A key is saved inside your encrypted vault.' : 'Add a key to enable API inference.'} The key is never shown again.</p>
    <form className="flex flex-wrap gap-2" onSubmit={async e => {
      e.preventDefault(); setBusy(true); setMessage('');
      const value = key; setKey('');
      try { setStatus(await api.put('/api/settings/provider', { apiKey: value })); setMessage('Key saved.'); }
      catch (error) { setMessage(errorMessage(error)); }
      finally { setBusy(false); }
    }}>
      <label className="sr-only" htmlFor="provider-key">OpenRouter API key</label>
      <input id="provider-key" name="provider-key" type="password" autoComplete="off" spellCheck={false} minLength={16} maxLength={512} value={key} onChange={e => setKey(e.target.value)} className={inputCls} placeholder="API key" required />
      <Button type="submit" disabled={busy || !key}>{busy ? 'Saving…' : 'Save key'}</Button>
    </form>
    {message && <p role="status" className="text-sm">{message}</p>}
  </Card>;
}
