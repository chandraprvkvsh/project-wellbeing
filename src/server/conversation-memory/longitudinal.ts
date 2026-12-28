import { LOCAL_USER_ID } from "@/server/config";
import { queryRows } from "@/server/db";
import { logger } from "@/server/log";
import { orTsQuery } from "@/server/util/fts";

/**
 * Evidence gathering for "how have I changed?", "what keeps recurring?", "which goals have I neglected?".
 * These return FACTS FROM THE RECORD (counts, dates, stated changes) — interpretation is left to the model,
 * which must stay within them (see CAVEATS). No psychological claims are produced here.
 */
export const LONGITUDINAL_CAVEATS =
  "Derived from your saved conversations, memories and goals only. Topic counts and 'last mentioned' dates are keyword-based approximations. Conversations you deleted or never had are invisible, so absence of evidence is not evidence of change.";

export async function getRecurringTopics(days = 180, limit = 12) {
  return (
    await queryRows<{ topic: string; conversations: string; last_seen: Date }>(
      `SELECT t AS topic, count(*) AS conversations, max(c.updated_at) AS last_seen
       FROM conversations c, unnest(c.topics) t
       WHERE c.user_id = $1 AND c.updated_at >= now() - ($2 || ' days')::interval GROUP BY t HAVING count(*) >= 2 ORDER BY count(*) DESC, max(c.updated_at) DESC LIMIT $3`,
      [LOCAL_USER_ID, String(days), limit],
    )
  ).map((r) => ({ topic: r.topic, conversations: Number(r.conversations), lastSeen: r.last_seen.toISOString() }));
}

export async function getNeglectedGoals(days = 30) {
  const goals = await queryRows<{ id: string; text: string; source: string }>(
    `SELECT id::text, title AS text, 'goal' AS source FROM goals WHERE user_id = $1 AND status = 'active'
     UNION ALL SELECT id::text, content AS text, 'memory' AS source FROM memories WHERE user_id = $1 AND status = 'active' AND kind = 'GOAL'`,
    [LOCAL_USER_ID],
  );
  const out: Array<{ goal: string; source: string; lastMentioned: string | null; daysSince: number | null }> = [];
  for (const g of goals) {
    const terms = (orTsQuery(g.text, 4) ?? "").split(" | ").filter(Boolean);
    let last: Date | null = null;
    if (terms.length) {
      try {
        const r = await queryRows<{ last: Date | null }>(
          `SELECT max(m.created_at) AS last FROM messages m JOIN conversations c ON c.id = m.conversation_id
           WHERE c.user_id = $1 AND m.role = 'user' AND m.tsv @@ to_tsquery('english', $2)`,
          [LOCAL_USER_ID, terms.slice(0, 3).join(" & ")],
        );
        last = r[0]?.last ?? null;
      } catch (e) {
        logger().warn({ err: (e as Error).message }, "goal mention lookup failed");
      }
    }
    const daysSince = last ? Math.floor((Date.now() - last.getTime()) / 864e5) : null;
    if (daysSince === null || daysSince >= days) out.push({ goal: g.text, source: g.source, lastMentioned: last?.toISOString() ?? null, daysSince });
  }
  return out;
}

/** Stated changes: memories that were superseded and what replaced them. */
export async function getChangeLog(days = 180, limit = 25) {
  return (
    await queryRows<{ old_content: string; new_content: string; at: Date }>(
      `SELECT o.content AS old_content, n.content AS new_content, o.updated_at AS at FROM memories o JOIN memories n ON n.id = o.superseded_by
       WHERE o.user_id = $1 AND o.status = 'superseded' AND o.updated_at >= now() - ($2 || ' days')::interval ORDER BY o.updated_at DESC LIMIT $3`,
      [LOCAL_USER_ID, String(days), limit],
    )
  ).map((r) => ({ before: r.old_content, after: r.new_content, at: r.at.toISOString() }));
}

export async function getDecisions(days = 180, limit = 25) {
  return (
    await queryRows<{ content: string; at: Date }>(
      `SELECT content, COALESCE(occurred_at, created_at) AS at FROM memories
       WHERE user_id = $1 AND status = 'active' AND type = 'episodic' AND content ~* '(decid|chose|choos|committed|resolved|will (quit|start|move|launch))'
         AND COALESCE(occurred_at, created_at) >= now() - ($2 || ' days')::interval ORDER BY at DESC LIMIT $3`,
      [LOCAL_USER_ID, String(days), limit],
    )
  ).map((r) => ({ decision: r.content, at: r.at.toISOString() }));
}

export async function getLongitudinalSnapshot(input: { days?: number } = {}) {
  const days = input.days ?? 180;
  const [recurringTopics, neglectedGoals, changes, decisions] = await Promise.all([getRecurringTopics(days), getNeglectedGoals(30), getChangeLog(days), getDecisions(days)]);
  return { windowDays: days, recurringTopics, neglectedGoals, changes, decisions, caveats: LONGITUDINAL_CAVEATS };
}
