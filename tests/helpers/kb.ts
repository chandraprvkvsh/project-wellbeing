import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resetEnvCache } from "@/server/config";
import { query, queryOne } from "@/server/db";

const TEST_MANIFEST = path.resolve(__dirname, "../rag/synthetic-manifest.json");

export interface KbEnv {
  root: string;
  knowledge: string;
  sources: string;
  cleanup: () => void;
}

/** A throw-away repo layout (<tmp>/knowledge/{manifest.yaml,sources}) wired into KNOWLEDGE_DIR. */
export function makeKnowledgeDir(prefix = "pw-kb-"): KbEnv {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const knowledge = path.join(root, "knowledge");
  const sources = path.join(knowledge, "sources");
  fs.mkdirSync(sources, { recursive: true });
  fs.copyFileSync(TEST_MANIFEST, path.join(knowledge, "manifest.yaml"));
  process.env.KNOWLEDGE_DIR = knowledge;
  resetEnvCache();
  return {
    root, knowledge, sources,
    cleanup: () => {
      fs.rmSync(root, { recursive: true, force: true });
      delete process.env.KNOWLEDGE_DIR;
      resetEnvCache();
    },
  };
}

export async function resetKnowledge(): Promise<void> {
  await query("DELETE FROM embeddings WHERE owner_type = 'knowledge_chunk'");
  await query("DELETE FROM kb_watch_events");
  await query("UPDATE kb_watch_state SET paused = false, last_scan_at = NULL, pending = 0, last_error = NULL, scanning = false");
  await query("DELETE FROM folder_scans");
  await query("DELETE FROM ingestion_jobs");
  await query("DELETE FROM knowledge_sources");
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 60_000, everyMs = 250): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("waitFor timed out");
    await sleep(everyMs);
  }
}

/** Backdate a file's mtime so the watcher's "recently modified" guard does not delay tests. */
export function age(file: string, secondsAgo = 30): void {
  const t = new Date(Date.now() - secondsAgo * 1000);
  fs.utimesSync(file, t, t);
}

export const count = async (sql: string, params: unknown[] = []): Promise<number> => Number((await queryOne<{ n: string }>(sql, params))!.n);
