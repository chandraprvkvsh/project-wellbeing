import type { ConversationDTO } from "@/shared/types";

export interface ConversationGroups {
  starred: ConversationDTO[];
  today: ConversationDTO[];
  yesterday: ConversationDTO[];
  week: ConversationDTO[];
  older: ConversationDTO[];
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Groups non-archived conversations for the sidebar: Starred, Today, Yesterday, Previous 7 days, Older (by updatedAt). */
export function groupConversations(list: ConversationDTO[], now: Date = new Date()): ConversationGroups {
  const today = startOfDay(now);
  const day = 86_400_000;
  const g: ConversationGroups = { starred: [], today: [], yesterday: [], week: [], older: [] };
  const sorted = [...list].sort((a, b) => +new Date(b.updatedAt) - +new Date(a.updatedAt));
  for (const c of sorted) {
    if (c.archived) continue;
    if (c.starred) g.starred.push(c);
    const t = +new Date(c.updatedAt);
    if (t >= today) g.today.push(c);
    else if (t >= today - day) g.yesterday.push(c);
    else if (t >= today - 7 * day) g.week.push(c);
    else g.older.push(c);
  }
  return g;
}
