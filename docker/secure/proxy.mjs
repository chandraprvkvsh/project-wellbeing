/** Preserve active authenticated work, and close truncated responses promptly. */
export function forwardPrivateResponse(upstream, downstream, { authorize, onActivity }) {
  upstream.on('data', () => {
    if (!authorize()) { upstream.destroy(); downstream.destroy(); return; }
    onActivity();
  });
  const interrupted = () => { upstream.destroy(); downstream.destroy(); };
  upstream.on('aborted', interrupted);
  upstream.on('error', interrupted);
  upstream.on('close', () => { if (!upstream.complete) interrupted(); });
  upstream.pipe(downstream);
}
