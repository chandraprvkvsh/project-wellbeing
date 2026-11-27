import { z } from "zod";
import type { EvidenceItem } from "@/shared/types";
import type { PassageResponse } from "@/shared/api";
import { queryOne } from "@/server/db";
import { AppError } from "@/server/errors";
import { parseQuery, route } from "@/server/http";
import { getMessage } from "@/server/conversations";

export const dynamic = "force-dynamic";

/** GET /api/messages/:id/passage?evidenceId=… — the retrieved passage behind a citation (evidence id or label like "K2"). */
export const GET = route<{ id: string }>(async ({ req, params }): Promise<PassageResponse> => {
  const { evidenceId } = parseQuery(req, z.object({ evidenceId: z.string().min(1).max(600) }));
  if (!z.string().uuid().safeParse(params.id).success) throw new AppError("not_found", "Message not found.");
  const msg = await getMessage(params.id);
  if (!msg) throw new AppError("not_found", "Message not found.");
  const item: EvidenceItem | undefined = msg.metadata.evidence?.find((e) => e.id === evidenceId || e.label === evidenceId);
  if (!item) {
    const web = msg.metadata.webSources?.find((w) => w.url === evidenceId);
    if (web) return { kind: "web", title: web.title, content: web.snippet ?? web.title, url: web.url };
    throw new AppError("not_found", "That source is not part of this message.");
  }
  const s = item.source;
  switch (item.type) {
    case "BOOK":
    case "RESEARCH":
    case "USER_DOCUMENT": {
      const chunkId = s.chunkId ?? item.id;
      if (z.string().uuid().safeParse(chunkId).success) {
        const { getChunkPassage } = await import("@/server/rag");
        const p = await getChunkPassage(chunkId).catch(() => null);
        if (p) return { kind: "knowledge_chunk", title: p.title, author: p.author, chapter: p.chapter, section: p.section, content: p.content, before: p.before, after: p.after, url: p.sourceUrl, license: p.license, visibility: p.visibility };
      }
      return { kind: "knowledge_chunk", title: s.title, author: s.author, chapter: s.chapter, section: s.section, content: item.content, url: s.url, visibility: s.visibility };
    }
    case "MEMORY": {
      const id = s.memoryId ?? item.id;
      const m = z.string().uuid().safeParse(id).success ? await queryOne<{ content: string }>("SELECT content FROM memories WHERE id = $1", [id]) : null;
      return { kind: "memory", title: s.title || "Memory", content: m?.content ?? item.content };
    }
    case "PERSONAL_CONTEXT":
      return { kind: "context", title: s.title, section: s.section, content: item.content };
    case "CONVERSATION":
      return { kind: "conversation", title: s.title, content: item.content };
    case "WEB":
      return { kind: "web", title: s.title, content: item.content, url: s.url };
    default:
      return { kind: "conversation", title: s.title, content: item.content };
  }
});
