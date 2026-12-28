import { LOCAL_USER_ID } from "@/server/config";
import { queryRows } from "@/server/db";

export interface RecentEvent {
  at: string;
  kind: "memory" | "conversation";
  text: string;
  conversationId?: string;
}

/** Recent episodic memories + recently active conversations (summary), newest first. */
export async function listRecentEvents(input: { days?: number; limit?: number } = {}): Promise<RecentEvent[]> {
  const days = input.days ?? 30;
  const limit = input.limit ?? 20;
  const mem = await queryRows<{ at: Date; content: string; source_conversation_id: string | null }>(
    `SELECT COALESCE(occurred_at, created_at) AS at, content, source_conversation_id FROM memories
     WHERE user_id = $1 AND status = 'active' AND type = 'episodic' AND COALESCE(occurred_at, created_at) >= now() - ($2 || ' days')::interval
     ORDER BY at DESC LIMIT $3`,
    [LOCAL_USER_ID, String(days), limit],
  );
  const conv = await queryRows<{ at: Date; id: string; title: string; summary: string | null }>(
    `SELECT updated_at AS at, id, title, summary FROM conversations
     WHERE user_id = $1 AND archived = false AND summary IS NOT NULL AND updated_at >= now() - ($2 || ' days')::interval ORDER BY updated_at DESC LIMIT $3`,
    [LOCAL_USER_ID, String(days), limit],
  );
  return [
    ...mem.map((m) => ({ at: m.at.toISOString(), kind: "memory" as const, text: m.content, conversationId: m.source_conversation_id ?? undefined })),
    ...conv.map((c) => ({ at: c.at.toISOString(), kind: "conversation" as const, text: `${c.title}: ${c.summary}`, conversationId: c.id })),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit);
}
