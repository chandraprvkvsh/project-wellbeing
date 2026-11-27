import fs from "node:fs/promises";
import path from "node:path";
import { dataPaths } from "@/server/config";
import { query } from "@/server/db";
import { ensureContextDocs } from "@/server/context";

/** Wipes personal data in the ISOLATED test DB + temp data dir (never the real DB: tests/setup forces wellbeing_test*). */
export async function resetPersonalData(): Promise<void> {
  const db = (await query<{ current_database: string }>("SELECT current_database()")).rows[0].current_database;
  if (!db.startsWith("wellbeing_test")) throw new Error(`Refusing to reset non-test database ${db}`);
  await query(
    `TRUNCATE context_narratives, life_context_versions, life_context_documents, context_sections, context_candidates, memories, memory_events,
       conversations, embeddings, goals, preferences, feedback, tool_calls RESTART IDENTITY CASCADE`,
  );
  const dir = dataPaths().context;
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  await ensureContextDocs(true);
  void path;
}

export async function insertConversation(title = "New conversation"): Promise<string> {
  const r = await query<{ id: string }>("INSERT INTO conversations (title) VALUES ($1) RETURNING id", [title]);
  return r.rows[0].id;
}

export async function insertMessage(conversationId: string, role: "user" | "assistant", content: string): Promise<string> {
  const r = await query<{ id: string }>("INSERT INTO messages (conversation_id, role, content) VALUES ($1,$2,$3) RETURNING id", [conversationId, role, content]);
  return r.rows[0].id;
}
