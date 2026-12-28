import { describe, expect, it } from "vitest";
import { groupConversations } from "@/lib/group";
import type { ConversationDTO } from "@/shared/types";

const mk = (id: string, updatedAt: string, extra: Partial<ConversationDTO> = {}): ConversationDTO => ({
  id, title: id, summary: null, topics: [], starred: false, archived: false, createdAt: updatedAt, updatedAt, ...extra,
});

describe("groupConversations", () => {
  const now = new Date(2026, 9, 15, 12, 0, 0);
  const d = (days: number, hour = 9) => new Date(2026, 9, 15 - days, hour).toISOString();
  it("buckets by recency and lists starred separately (also in their time bucket)", () => {
    const g = groupConversations(
      [mk("a", d(0)), mk("b", d(1)), mk("c", d(4)), mk("d", d(30), { starred: true }), mk("e", d(0), { archived: true })],
      now,
    );
    expect(g.today.map((c) => c.id)).toEqual(["a"]);
    expect(g.yesterday.map((c) => c.id)).toEqual(["b"]);
    expect(g.week.map((c) => c.id)).toEqual(["c"]);
    expect(g.older.map((c) => c.id)).toEqual(["d"]);
    expect(g.starred.map((c) => c.id)).toEqual(["d"]);
  });
  it("sorts newest first", () => {
    const g = groupConversations([mk("old", d(0, 8)), mk("new", d(0, 11))], now);
    expect(g.today.map((c) => c.id)).toEqual(["new", "old"]);
  });
});
