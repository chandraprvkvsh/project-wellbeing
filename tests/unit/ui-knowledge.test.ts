import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/AppProvider", () => ({ useApp: () => ({ toast: vi.fn(), undoable: vi.fn(), settings: null }) }));

import { AddKnowledge } from "@/components/knowledge/AddKnowledge";
import { SourceCard, type SourceHandlers } from "@/components/knowledge/SourceCard";
import { EditSourceModal } from "@/components/knowledge/SourceDialogs";
import { WatcherStrip } from "@/components/knowledge/WatcherStrip";
import { agoShort, fmtTokens, fmtUsd, isSupportedName, sourceActions, sourceStatus } from "@/components/knowledge/status";
import type { KnowledgeSourceDTO } from "@/shared/types";

const src = (over: Partial<KnowledgeSourceDTO> = {}): KnowledgeSourceDTO => ({
  id: "11111111-1111-1111-1111-111111111111", manifestId: null, title: "Sample Alpha", author: "Alex Sampleton", category: "general", sourceType: "book", visibility: "USER_PRIVATE", sourceUrl: null,
  license: null, provenance: null, publicationYear: 2018, authority: 0.8, reliabilityNotes: null, acquisitionStatus: "available", ingestionStatus: "ingested", priority: 2, notes: null, description: null,
  lastError: null, lastIndexedAt: new Date().toISOString(), documentCount: 1, chunkCount: 120, embeddedChunkCount: 120, enabled: true, tokenCount: 45000, embedCostUsd: 0.006, staleEmbeddings: 0, ...over,
});
const noop = () => undefined;
const handlers: SourceHandlers = { inspect: noop, toggle: noop, edit: noop, replace: noop, reindex: noop, test: noop, contextual: noop, remove: noop, notDuplicate: noop, upload: noop };

describe("sourceStatus precedence", () => {
  it("ready / not indexed", () => {
    expect(sourceStatus(src())).toMatchObject({ key: "ready", label: "Ready", tone: "local" });
    expect(sourceStatus(src({ ingestionStatus: "not_ingested", chunkCount: 0 }))).toMatchObject({ key: "not_indexed" });
  });
  it("indexing shows live percentage", () => {
    expect(sourceStatus(src({ ingestionStatus: "ingesting", indexing: { progress: 0.43, stage: "embed", status: "running" } }))).toMatchObject({ key: "indexing", label: "Indexing 43%", detail: "Stage: embed" });
    expect(sourceStatus(src({ ingestionStatus: "queued" })).label).toBe("Indexing…");
  });
  it("failed uses the plain-language hint; partial vs update pending are told apart", () => {
    expect(sourceStatus(src({ ingestionStatus: "failed", hint: "This PDF is a scan.", lastError: "No readable text" }))).toMatchObject({ key: "failed", tone: "danger", detail: "This PDF is a scan." });
    expect(sourceStatus(src({ ingestionStatus: "partial", lastError: "429" })).key).toBe("partial");
    expect(sourceStatus(src({ ingestionStatus: "partial", lastError: "Update pending — the previous version stays searchable. 429" })).key).toBe("update_pending");
  });
  it("disabled, missing file, deleted and needs-file beat the rest in that order", () => {
    expect(sourceStatus(src({ enabled: false, fileMissing: true, ingestionStatus: "failed" })).key).toBe("disabled");
    expect(sourceStatus(src({ fileMissing: true })).key).toBe("missing");
    expect(sourceStatus(src({ deletedAt: new Date().toISOString(), enabled: false })).key).toBe("deleted");
    expect(sourceStatus(src({ acquisitionStatus: "needs_upload", ingestionStatus: "not_ingested", chunkCount: 0, notes: "Buy it" }))).toMatchObject({ key: "needs_file", detail: "Buy it" });
  });
  it("stale embeddings are flagged on an otherwise ready source", () => {
    expect(sourceStatus(src({ staleEmbeddings: 12 }))).toMatchObject({ key: "stale", label: "Needs re-embedding" });
  });
});

describe("sourceActions", () => {
  it("offers sensible actions per state", () => {
    expect(sourceActions(src())).toMatchObject({ canToggle: true, canReindex: true, canRetry: false, canTest: true, canContextual: true, canReplace: true });
    expect(sourceActions(src({ contextual: true })).canContextual).toBe(false);
    expect(sourceActions(src({ ingestionStatus: "failed" })).canRetry).toBe(true);
    expect(sourceActions(src({ enabled: false }))).toMatchObject({ canTest: false, canToggle: true });
    expect(sourceActions(src({ ingestionStatus: "ingesting" }))).toMatchObject({ canReindex: false, canReplace: false });
    expect(sourceActions(src({ acquisitionStatus: "needs_upload", ingestionStatus: "not_ingested", chunkCount: 0 }))).toMatchObject({ canReindex: false, canTest: false, canToggle: false });
  });
});

describe("helpers", () => {
  it("supported file names", () => {
    for (const n of ["a.pdf", "B.EPUB", "notes.md", "x.markdown", "c.docx", "d.html", "e.htm", "f.txt", "dir/sub/g.pdf"]) expect(isSupportedName(n), n).toBe(true);
    for (const n of ["a.mobi", "b.azw3", "c.exe", ".hidden.pdf", "noext", "d.pdf.part", "e.jpg"]) expect(isSupportedName(n), n).toBe(false);
  });
  it("relative time, money and token formatting", () => {
    const now = Date.parse("2026-10-02T12:00:00Z");
    expect(agoShort(null, now)).toBe("never");
    expect(agoShort("2026-10-02T11:59:58Z", now)).toBe("just now");
    expect(agoShort("2026-10-02T11:59:48Z", now)).toBe("12 s ago");
    expect(agoShort("2026-10-02T11:57:00Z", now)).toBe("3 min ago");
    expect(agoShort("2026-10-02T09:00:00Z", now)).toBe("3 h ago");
    expect(agoShort("2026-09-29T12:00:00Z", now)).toBe("3 d ago");
    expect(fmtUsd(0)).toBe("$0");
    expect(fmtUsd(0.004)).toBe("<$0.01");
    expect(fmtUsd(0.126)).toBe("$0.126");
    expect(fmtUsd(12.3)).toBe("$12.30");
    expect(fmtUsd(undefined)).toBe("—");
    expect(fmtTokens(0)).toBe("0");
    expect(fmtTokens(850)).toBe("850");
    expect(fmtTokens(45_000)).toBe("45k");
    expect(fmtTokens(2_300_000)).toBe("2.3M");
  });
});

describe("components render without crashing (server-side smoke render)", () => {
  const html = (el: Parameters<typeof renderToString>[0]) => renderToString(el);
  it("SourceCard in many states", () => {
    const states: Array<Partial<KnowledgeSourceDTO>> = [
      {}, { enabled: false }, { ingestionStatus: "failed", lastError: "No readable text could be extracted", hint: "This PDF is a scan.", chunkCount: 0 }, { fileMissing: true },
      { ingestionStatus: "ingesting", indexing: { progress: 0.5, stage: "embed", status: "running" } }, { contextual: true, suspiciousChunks: 3, version: 2 },
      { duplicateOf: { id: "x", title: "Sample Notes" } }, { acquisitionStatus: "needs_upload", ingestionStatus: "not_ingested", chunkCount: 0, notes: "Under copyright" },
      { sourceUrl: "https://example.org/book", visibility: "PUBLIC", license: "CC BY" }, { sourceUrl: "javascript:alert(1)" },
    ];
    for (const s of states) {
      const out = html(createElement(SourceCard, { s: src(s), selected: false, onSelect: noop, busy: false, h: handlers }));
      expect(out).toContain("Sample Alpha");
      expect(out).toContain('data-testid="source-card"');
    }
    const flagged = html(createElement(SourceCard, { s: src({ suspiciousChunks: 3, contextual: true, duplicateOf: { id: "x", title: "Sample Notes" } }), selected: true, onSelect: noop, busy: false, h: handlers }));
    expect(flagged).toMatch(/3(<!-- -->)? flagged/);
    expect(flagged).toContain("Contextual");
    expect(flagged).toContain("These are different books");
    expect(html(createElement(SourceCard, { s: src({ sourceUrl: "javascript:alert(1)" }), selected: false, onSelect: noop, busy: false, h: handlers }))).not.toContain("javascript:alert");
    expect(html(createElement(SourceCard, { s: src({ title: "<script>alert(1)</script>" }), selected: false, onSelect: noop, busy: false, h: handlers }))).not.toContain("<script>alert");
  });
  it("AddKnowledge shows the drop zone, folder picker and the URL form", () => {
    const out = html(createElement(AddKnowledge, { onAdded: noop }));
    for (const t of ["Add knowledge", "Choose files", "Choose a folder", "Add from a web address", "USER_PRIVATE"]) expect(out).toContain(t);
  });
  it("WatcherStrip renders a skeleton before data arrives; EditSourceModal renders closed", () => {
    expect(html(createElement(WatcherStrip, {}))).toContain("animate-pulse");
    expect(html(createElement(EditSourceModal, { source: null, categories: [], onClose: noop, onSaved: noop }))).not.toContain("Edit source details");
  });
});
