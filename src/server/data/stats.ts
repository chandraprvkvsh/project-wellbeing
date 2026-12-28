import fs from "node:fs/promises";
import path from "node:path";
import { dataPaths } from "@/server/config";
import { queryOne } from "@/server/db";

async function dirBytes(dir: string): Promise<number> {
  let total = 0;
  let entries: import("node:fs").Dirent[] = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirBytes(p);
    else if (e.isFile()) total += (await fs.stat(p)).size;
  }
  return total;
}

export async function dataStats() {
  const row = await queryOne<Record<string, string>>(`SELECT
    (SELECT count(*) FROM conversations)::text AS conversations,
    (SELECT count(*) FROM messages)::text AS messages,
    (SELECT count(*) FROM memories WHERE status IN ('active','candidate'))::text AS memories,
    (SELECT count(*) FROM life_context_documents)::text AS "contextDocs",
    (SELECT count(*) FROM knowledge_sources)::text AS "knowledgeSources",
    (SELECT count(*) FROM knowledge_chunks)::text AS chunks,
    (SELECT count(*) FROM embeddings)::text AS embeddings`);
  const p = dataPaths();
  const num = (k: string) => Number(row?.[k] ?? 0);
  return {
    conversations: num("conversations"),
    messages: num("messages"),
    memories: num("memories"),
    contextDocs: num("contextDocs"),
    knowledgeSources: num("knowledgeSources"),
    chunks: num("chunks"),
    embeddings: num("embeddings"),
    uploadsBytes: await dirBytes(p.uploads),
    exportsBytes: await dirBytes(p.exports),
    backupsBytes: await dirBytes(p.backups),
  };
}
