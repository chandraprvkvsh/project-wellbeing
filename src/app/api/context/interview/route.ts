import { z } from "zod";
import { route, parseJson, sseResponse } from "@/server/http";
import { extractContextFromNarrative, MAX_NARRATIVE_CHARS } from "@/server/context/extraction";

export const dynamic = "force-dynamic";
export const maxDuration = 600;

const Body = z.object({ text: z.string().min(1).max(MAX_NARRATIVE_CHARS, { error: `That is more than ${MAX_NARRATIVE_CHARS.toLocaleString()} characters. Split it into a few sessions — each one is added to your context and the review step merges them.` }) }).strict();
// a long narrative is a big JSON body: allow ~4 bytes per character (UTF-8) plus overhead
export const POST = route(async ({ req, requestId }) => {
  const { text } = await parseJson(req, Body, { maxBytes: MAX_NARRATIVE_CHARS * 4 + 4096 });
  if (!req.headers.get('accept')?.includes('text/event-stream')) return extractContextFromNarrative(text, { signal: req.signal });
  return sseResponse(async (send, signal) => {
    send({ type: 'status', message: 'Reading your story…' });
    const heartbeat = setInterval(() => send({ type: 'status', message: 'Still extracting details…' }), 10000);
    try {
      const result = await extractContextFromNarrative(text, { signal: AbortSignal.any([signal, AbortSignal.timeout(600000)]) });
      send({ type: 'done', result });
    } finally { clearInterval(heartbeat); }
  }, requestId);
}, { rateLimit: 20 });
