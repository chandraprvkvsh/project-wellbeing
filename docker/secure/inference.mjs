/** Verify lifecycle cleanup, never a claim of forensic RAM/GPU erasure. */
export async function unloadInference(base, fetcher = fetch, { wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const request = async (path, options = {}) => {
    const response = await fetcher(base + path, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw Error('Inference cleanup unavailable');
    return response.json();
  };
  const loaded = await request('/api/ps');
  if (!Array.isArray(loaded.models) || loaded.models.length > 16) throw Error('Invalid inference status');
  for (const model of loaded.models) {
    if (typeof model.name !== 'string' || !model.name) throw Error('Invalid loaded model');
    const result = await request('/api/generate', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: model.name, keep_alive: 0, stream: false }) });
    if (!result.done || result.error) throw Error('Inference unload refused');
  }
  // Ollama can acknowledge unload before its inventory is updated. Keep access revoked while waiting.
  for (let attempt = 0; attempt < 50; attempt++) {
    const after = await request('/api/ps');
    if (!Array.isArray(after.models)) throw Error('Invalid inference status');
    if (!after.models.length) return;
    if (attempt < 49) await wait(100);
  }
  throw Error('Inference is still loaded');
}
