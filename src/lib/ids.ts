/** A fresh UUID per send (works on plain-http LAN origins too, where crypto.randomUUID is unavailable). */
export function newClientId(): string {
  const c = typeof crypto !== "undefined" ? crypto : undefined;
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Decides which clientMessageId a send uses: a retry of the SAME text after a failed attempt reuses the id
 * (so the server stores the message once); anything else gets a fresh id.
 */
export function pickClientId(prev: { text: string; id: string } | null, text: string, make: () => string = newClientId): string {
  return prev && prev.text === text ? prev.id : make();
}
