import pLimit from "p-limit";
import { z } from "zod";
import { ai, resolveUtilityModel } from "@/server/ai";
import { env } from "@/server/config";
import { logger } from "@/server/log";

/**
 * Contextual retrieval (opt-in): every chunk gets a one-or-two sentence "where am I in the book" prefix written by the utility model.
 * The prefix is embedded and keyword-indexed together with the chunk but never shown as part of the passage, so citations stay verbatim.
 * Structure is prompt-cache friendly: the document-level context comes first and is identical for every batch of the same book.
 */

export interface ContextualChunk {
  id: string;
  content: string;
  path: string[]; // heading path, e.g. ["Book II", "Letter 12"]
}

export interface ContextualUsage {
  inputTokens: number;
  outputTokens: number;
  calls: number;
}

const BATCH = 8;
const Summary = z.object({ summary: z.string() });
const Prefixes = z.object({ items: z.array(z.object({ n: z.number().int(), context: z.string() })) });

const SYSTEM = [
  "You write short retrieval context for passages of a book or document so that a search engine can find them later.",
  "For each numbered passage write ONE or TWO sentences (at most 50 words) that situate it: name the work and where in it the passage sits (part/chapter/section) and say what it is about, using the document summary and outline.",
  "Rules: do not quote or repeat the passage; do not add facts that are not supported by the summary, outline or passage; no opinions; no markdown. Plain sentences only.",
  'Return JSON: {"items":[{"n":1,"context":"..."}]} with one item per passage, same numbers.',
].join("\n");

export interface CostEstimate {
  chunks: number;
  inputTokens: number;
  outputTokens: number;
  usd: number | undefined;
  assumedPricePerMillion: { input: number; output: number };
  note: string;
}

/** Rough cost of contextual indexing (a ~700-token shared document context per batch + the chunks in, ~45 tokens out per chunk). */
export function estimateContextualCost(chunks: number, avgChunkTokens = 380, docs = 1): CostEstimate {
  const batches = Math.ceil(chunks / BATCH);
  const inputTokens = batches * 700 + chunks * (avgChunkTokens + 25) + docs * 3500;
  const outputTokens = chunks * 45 + docs * 160;
  const p = { input: env().CONTEXTUAL_PRICE_IN_PER_M, output: env().CONTEXTUAL_PRICE_OUT_PER_M };
  const usd = (inputTokens / 1e6) * p.input + (outputTokens / 1e6) * p.output;
  return {
    chunks, inputTokens, outputTokens, usd: p.input === 0 && p.output === 0 ? undefined : Math.round(usd * 100) / 100, assumedPricePerMillion: p,
    note: p.input === 0 && p.output === 0 ? "Price estimate unavailable. Configure CONTEXTUAL_PRICE_IN_PER_M and CONTEXTUAL_PRICE_OUT_PER_M for your provider before estimating cost." : `Estimate using assumed prices of $${p.input}/M input and $${p.output}/M output tokens (set CONTEXTUAL_PRICE_IN_PER_M / CONTEXTUAL_PRICE_OUT_PER_M to match your model). Chunks that already have a prefix are reused for free.`,
  };
}

/** Generates prefixes for `chunks`. Never throws: chunks whose batch fails simply get no prefix (reported in `failed`). */
export async function generateContextPrefixes(input: {
  title: string;
  author: string | null;
  outline: string[];
  opening: string; // first few thousand characters of the document (for the summary)
  chunks: ContextualChunk[];
  onProgress?: (done: number, total: number) => void;
  signal?: { expired: () => boolean };
}): Promise<{ prefixes: Map<string, string>; usage: ContextualUsage; failed: number }> {
  const prefixes = new Map<string, string>();
  const usage: ContextualUsage = { inputTokens: 0, outputTokens: 0, calls: 0 };
  let failed = 0;
  if (!input.chunks.length) return { prefixes, usage, failed };
  const model = resolveUtilityModel();
  const add = (u: { inputTokens?: number; outputTokens?: number }) => {
    usage.inputTokens += u.inputTokens ?? 0;
    usage.outputTokens += u.outputTokens ?? 0;
    usage.calls += 1;
  };

  let summary = "";
  try {
    const r = await ai().generateJSON({
      ...model, purpose: "rag.contextual.summary", schemaName: "doc_summary", schema: Summary,
      instructions: "Summarise this document opening in at most 90 words: what the work is, who wrote it, its subject and approach. Plain prose, no markdown.",
      input: `Title: ${input.title}\nAuthor: ${input.author ?? "unknown"}\n\n${input.opening.slice(0, 9000)}`,
    });
    summary = r.data.summary.trim();
    add(r.usage);
  } catch (e) {
    logger().warn({ err: (e as Error).message }, "contextual: summary failed, continuing with title only");
  }
  const outline = input.outline.slice(0, 60).join(" | ");
  const docContext = `Work: ${input.title}${input.author ? ` by ${input.author}` : ""}\nSummary: ${summary || "(none)"}\nOutline: ${outline || "(none)"}`;

  const batches: ContextualChunk[][] = [];
  for (let i = 0; i < input.chunks.length; i += BATCH) batches.push(input.chunks.slice(i, i + BATCH));
  const limit = pLimit(4);
  let done = 0;
  await Promise.all(
    batches.map((b) =>
      limit(async () => {
        if (input.signal?.expired()) {
          failed += b.length;
          return;
        }
        try {
          const passages = b.map((c, i) => `[${i + 1}] (${c.path.filter(Boolean).join(" › ") || "front matter"})\n${c.content.length > 900 ? c.content.slice(0, 900) + "…" : c.content}`).join("\n\n");
          const r = await ai().generateJSON({
            ...model, purpose: "rag.contextual.prefix", schemaName: "chunk_contexts", schema: Prefixes,
            instructions: SYSTEM, input: `${docContext}\n\nPassages:\n${passages}`,
          });
          add(r.usage);
          for (const it of r.data.items) {
            const chunk = b[it.n - 1];
            const text = it.context.replace(/\s+/g, " ").trim();
            if (chunk && text.length >= 10 && text.length <= 600) prefixes.set(chunk.id, text);
          }
          failed += b.filter((c) => !prefixes.has(c.id)).length;
        } catch (e) {
          failed += b.length;
          logger().warn({ err: (e as Error).message, batch: b.length }, "contextual: batch failed");
        } finally {
          done += b.length;
          input.onProgress?.(Math.min(done, input.chunks.length), input.chunks.length);
        }
      }),
    ),
  );
  return { prefixes, usage, failed };
}
