import fs from "node:fs";
import path from "node:path";
import { dataPaths, LOCAL_USER_ID, resetEnvCache } from "@/server/config";
import { query, queryOne } from "@/server/db";

/** Offline by default: no real OpenAI calls from data tests (embedding steps degrade to warnings). */
export function useOfflineAI(fakeKey = "") {
  process.env.OPENAI_API_KEY = fakeKey;
  resetEnvCache();
}

/** Empties every user-data table in the dedicated test DB (never the real DB: tests/setup forces wellbeing_test*). */
export async function wipeAll() {
  const db = await queryOne<{ d: string }>("SELECT current_database() AS d");
  if (!db?.d.startsWith("wellbeing_test")) throw new Error("refusing to wipe non-test database");
  await query(
    `TRUNCATE tool_calls, web_research_logs, retrieval_logs, feedback, conversation_summaries, messages, conversations, memory_events, memories,
              context_candidates, life_context_versions, life_context_documents, goals, preferences, embeddings, embedding_cache,
              ingestion_jobs, knowledge_chunks, knowledge_documents, knowledge_sources RESTART IDENTITY CASCADE`,
  );
  for (const d of Object.values(dataPaths())) {
    fs.mkdirSync(d, { recursive: true });
    for (const f of fs.readdirSync(d)) fs.rmSync(path.join(d, f), { recursive: true, force: true });
  }
}

export const ids = {
  conv: "11111111-1111-4111-8111-111111111111",
  conv2: "11111111-1111-4111-8111-222222222222",
  m1: "22222222-2222-4222-8222-000000000001",
  m2: "22222222-2222-4222-8222-000000000002",
  m3: "22222222-2222-4222-8222-000000000003",
  mem1: "33333333-3333-4333-8333-000000000001",
  mem2: "33333333-3333-4333-8333-000000000002",
  ev1: "44444444-4444-4444-8444-000000000001",
  goal: "55555555-5555-4555-8555-000000000001",
  sum: "66666666-6666-4666-8666-000000000001",
  fb: "77777777-7777-4777-8777-000000000001",
};

/** Seeds a small but complete personal data set via SQL. */
export async function seedPersonal(opts: { secretText?: string } = {}) {
  await query("INSERT INTO conversations (id, user_id, title, summary, topics, starred) VALUES ($1,$2,'Career change','Discussed leaving a job to open a bakery',ARRAY['career','bakery'],true)", [ids.conv, LOCAL_USER_ID]);
  await query("INSERT INTO conversations (id, user_id, title) VALUES ($1,$2,'Sleep habits')", [ids.conv2, LOCAL_USER_ID]);
  await query("INSERT INTO messages (id, conversation_id, role, content, metadata) VALUES ($1,$2,'user',$3,'{}')", [ids.m1, ids.conv, `Should I quit my job to start a company? ${opts.secretText ?? ""}`.trim()]);
  await query(
    `INSERT INTO messages (id, conversation_id, role, content, metadata, important) VALUES ($1,$2,'assistant','Consider your financial runway and risk tolerance first.',$3::jsonb,true)`,
    [ids.m2, ids.conv, JSON.stringify({ model: "example-model", usage: { inputTokens: 10, outputTokens: 20 }, api_key: opts.secretText ?? "leak" })],
  );
  await query("INSERT INTO messages (id, conversation_id, role, content) VALUES ($1,$2,'user','I sleep badly after late meals')", [ids.m3, ids.conv2]);
  const seqs = await query<{ id: string; seq: string }>("SELECT id, seq::text AS seq FROM messages WHERE conversation_id = $1 ORDER BY seq", [ids.conv]);
  await query("INSERT INTO conversation_summaries (id, conversation_id, kind, content, topics, from_seq, to_seq) VALUES ($1,$2,'rolling','User weighs leaving job for a bakery',ARRAY['bakery'],$3,$4)", [ids.sum, ids.conv, seqs.rows[0].seq, seqs.rows[1].seq]);
  await query("INSERT INTO feedback (id, message_id, rating, comment) VALUES ($1,$2,'up','helpful')", [ids.fb, ids.m2]);
  await query(
    `INSERT INTO memories (id, type, kind, domain, content, source_conversation_id, source_message_id, confidence, importance, permanence, status, user_confirmed)
     VALUES ($1,'semantic','GOAL','career','User wants to open a bakery in 2027',$3,$4,0.9,0.8,'long_term','superseded',true),
            ($2,'semantic','GOAL','career','User postponed the bakery until 2028',$3,$4,0.9,0.8,'long_term','active',true)`,
    [ids.mem1, ids.mem2, ids.conv, ids.m1],
  );
  await query("UPDATE memories SET superseded_by = $2 WHERE id = $1", [ids.mem1, ids.mem2]);
  await query("INSERT INTO memory_events (id, memory_id, event_type, reason) VALUES ($1,$2,'superseded','correction')", [ids.ev1, ids.mem1]);
  await query("INSERT INTO goals (id, user_id, title, domain, target_date, progress) VALUES ($1,$2,'Open the shop','career','2028-01-15',0.25)", [ids.goal, LOCAL_USER_ID]);
  await query(
    `INSERT INTO preferences (user_id, key, value) VALUES ($1,'settings',$2::jsonb),($1,'advice',$3::jsonb),($1,'prompt.system',$4::jsonb),($1,'openai_api_key',$5::jsonb),($1,'vendor',$6::jsonb)`,
    [LOCAL_USER_ID, JSON.stringify({ model: "example-model", debugMode: true }), JSON.stringify({ directness: "direct" }), JSON.stringify("custom system prompt"), JSON.stringify("sk-proj-SECRETVALUEabcdefghijklmnop"), JSON.stringify({ api_key: "zzz", region: "eu" })],
  );
  // context docs written directly (v1 blank → v2 edited → v3 edited)
  const doc = await queryOne<{ id: string }>("INSERT INTO life_context_documents (user_id, domain, title, content, current_version) VALUES ($1,'career','Career','Current role: teacher. Goal: open a bakery.',3) RETURNING id", [LOCAL_USER_ID]);
  for (const [v, content, source] of [[1, "", "seed"], [2, "Current role: teacher.", "manual"], [3, "Current role: teacher. Goal: open a bakery.", "manual"]] as const) {
    await query("INSERT INTO life_context_versions (document_id, version, content, change_summary, source) VALUES ($1,$2,$3,$4,$5)", [doc!.id, v, content, `edit ${v}`, source]);
  }
}

export async function snapshot() {
  const n = async (sql: string) => Number((await queryOne<{ n: string }>(sql))!.n);
  return {
    conversations: await n("SELECT count(*)::text n FROM conversations"),
    messages: await n("SELECT count(*)::text n FROM messages"),
    summaries: await n("SELECT count(*)::text n FROM conversation_summaries"),
    feedback: await n("SELECT count(*)::text n FROM feedback"),
    memories: await n("SELECT count(*)::text n FROM memories"),
    memoryEvents: await n("SELECT count(*)::text n FROM memory_events"),
    goals: await n("SELECT count(*)::text n FROM goals"),
    contextCareer: (await queryOne<{ content: string }>("SELECT content FROM life_context_documents WHERE domain = 'career'"))?.content.trim() ?? null,
    messageContents: (await query<{ content: string }>("SELECT content FROM messages ORDER BY date_trunc('milliseconds', created_at), content")).rows.map((r) => r.content),
    memoryContents: (await query<{ content: string; status: string; sb: string | null }>("SELECT content, status, superseded_by::text sb FROM memories ORDER BY content")).rows.map((r) => `${r.content}|${r.status}|${r.sb ? "sup" : ""}`),
    summarySeq: (await queryOne<{ f: string; t: string }>("SELECT (SELECT seq::text FROM messages m WHERE m.conversation_id = s.conversation_id ORDER BY seq LIMIT 1) = from_seq::text AS f, true AS t FROM conversation_summaries s"))?.f ?? null,
  };
}

export const kids = {
  pubSource: "99999999-9999-4999-8999-000000000001",
  privSource: "99999999-9999-4999-8999-000000000002",
  pubDoc: "aaaaaaaa-aaaa-4aaa-8aaa-000000000001",
  privDoc: "aaaaaaaa-aaaa-4aaa-8aaa-000000000002",
  pubChunk: "bbbbbbbb-bbbb-4bbb-8bbb-000000000001",
  privChunk: "bbbbbbbb-bbbb-4bbb-8bbb-000000000002",
};

/** One public + one USER_PRIVATE source, each with a document, a chunk and a (fake, constant) vector. */
export async function seedKnowledge() {
  for (const [sid, did, cid, vis, title, text] of [
    [kids.pubSource, kids.pubDoc, kids.pubChunk, "PUBLIC", "Sample Notes", "This synthetic field note describes how a team records observations before choosing its next experiment."],
    [kids.privSource, kids.privDoc, kids.privChunk, "USER_PRIVATE", "My journal", "Private note about a planning meeting."],
  ] as const) {
    await query("INSERT INTO knowledge_sources (id, title, visibility, source_type, ingestion_status) VALUES ($1,$2,$3,'book','ingested')", [sid, title, vis]);
    await query("INSERT INTO knowledge_documents (id, source_id, title, content_hash, status) VALUES ($1,$2,$3,$4,'embedded')", [did, sid, title, `hash-${did}`]);
    await query("INSERT INTO knowledge_chunks (id, document_id, source_id, chunk_index, content, content_hash, title, visibility) VALUES ($1,$2,$3,0,$4,$5,$6,$7)", [cid, did, sid, text, `ch-${cid}`, title, vis]);
    await query("INSERT INTO embeddings (owner_type, owner_id, content_hash, model, embedding) VALUES ('knowledge_chunk',$1,'x','m', array_fill(0.1::real, ARRAY[1536])::vector)", [cid]);
  }
}

export async function seedPersonalVectors() {
  for (const [t, id] of [["memory", ids.mem2], ["conversation_summary", ids.sum], ["goal", ids.goal]] as const) {
    await query("INSERT INTO embeddings (owner_type, owner_id, content_hash, model, embedding) VALUES ($1,$2,'x','m', array_fill(0.2::real, ARRAY[1536])::vector) ON CONFLICT DO NOTHING", [t, id]);
  }
  await query("INSERT INTO embedding_cache (content_hash, model, embedding) VALUES ('private-text-hash','m', array_fill(0.3::real, ARRAY[1536])::vector) ON CONFLICT DO NOTHING");
}

let ip = 0;
/** Builds a NextRequest with a unique client IP so the in-memory rate limiter never interferes between tests. */
export async function req(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const { NextRequest } = await import("next/server");
  return new NextRequest(`http://localhost${url}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "content-type": "application/json", "x-forwarded-for": `10.0.0.${++ip}`, ...headers },
  });
}
