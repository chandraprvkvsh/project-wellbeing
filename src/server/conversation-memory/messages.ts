import { queryRows } from "@/server/db";

export interface ConvMessage {
  id: string;
  seq: number;
  role: "user" | "assistant";
  content: string;
  important: boolean;
  created_at: Date;
}

/** Completed user/assistant messages in order (errored/streaming/empty ones are never sent to the model). */
export async function loadMessages(conversationId: string): Promise<ConvMessage[]> {
  const rows = await queryRows<Omit<ConvMessage, "seq"> & { seq_text: string }>(
    `SELECT id, seq::text AS seq_text, role, content, important, created_at FROM messages
     WHERE conversation_id = $1 AND role IN ('user','assistant') AND status IN ('complete','cancelled') AND content <> '' ORDER BY seq`,
    [conversationId],
  );
  return rows.map(({ seq_text, ...r }) => ({ ...r, seq: Number(seq_text) }));
}

export function transcript(msgs: ConvMessage[], perMessage = 1500, total = 24_000): string {
  let out = "";
  for (const m of msgs) {
    const line = `${m.role === "user" ? "User" : "Advisor"}: ${m.content.length > perMessage ? m.content.slice(0, perMessage) + " …" : m.content}\n\n`;
    if (out.length + line.length > total) break;
    out += line;
  }
  return out.trim();
}
