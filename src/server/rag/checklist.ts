import fs from "node:fs";
import path from "node:path";
import { dataPaths } from "@/server/config";
import { queryRows } from "@/server/db";
import { findLocalFile } from "@/server/rag/manifest";

export type ChecklistStatus = "ingested" | "partial" | "failed" | "have-file" | "missing" | "auto-pending";

export interface ChecklistRow {
  sourceId: string;
  id: string;
  title: string;
  author: string | null;
  category: string;
  tier: number | null;
  /** auto = downloaded for you; supply = you provide the file */
  route: "auto" | "supply";
  status: ChecklistStatus;
  expectedFilename: string | null;
  /** Repo-relative path of the file we found, if any. */
  localFile: string | null;
  chunks: number;
  error: string | null;
  sourceUrl: string | null;
  license: string | null;
  note: string | null;
}

export interface ChecklistSummary {
  total: number;
  ingested: number;
  haveFile: number;
  missing: number;
  failed: number;
  autoPending: number;
  byTier: Array<{ tier: number; total: number; ingested: number; missing: number; haveFile: number }>;
  byCategory: Array<{ category: string; total: number; ingested: number; missing: number }>;
}

/** One row per catalogue entry: do I have the file, is it ingested, is it still to acquire? */
export async function buildChecklist(): Promise<{ summary: ChecklistSummary; rows: ChecklistRow[] }> {
  const raw = await queryRows<{
    id: string; manifest_id: string; title: string; author: string | null; category: string; tier: number | null; acquisition_status: string; ingestion_status: string;
    local_path: string | null; expected_filename: string | null; last_error: string | null; source_url: string | null; license: string | null; notes: string | null; chunks: string;
  }>(
    `SELECT s.id, s.manifest_id, s.title, s.author, s.category, s.tier, s.acquisition_status, s.ingestion_status, s.local_path, s.expected_filename, s.last_error,
            s.source_url, s.license, s.edition_note AS notes,
            (SELECT count(*) FROM knowledge_chunks c WHERE c.source_id = s.id) AS chunks
       FROM knowledge_sources s WHERE s.manifest_id IS NOT NULL ORDER BY s.tier NULLS LAST, s.category, s.title`,
  );
  const rows: ChecklistRow[] = raw.map((r) => {
    const supply = r.acquisition_status === "needs_upload";
    const found = supply && r.local_path && !r.local_path.startsWith("data:") ? findLocalFile(r.local_path) : null;
    let status: ChecklistStatus;
    if (r.ingestion_status === "ingested") status = "ingested";
    else if (r.ingestion_status === "failed") status = "failed";
    else if (r.ingestion_status === "partial") status = "partial";
    else if (supply) status = found ? "have-file" : "missing";
    else status = "auto-pending";
    return {
      sourceId: r.id, id: r.manifest_id, title: r.title, author: r.author, category: r.category, tier: r.tier,
      route: supply ? "supply" : "auto", status, expectedFilename: r.expected_filename, localFile: found, chunks: Number(r.chunks),
      error: r.last_error, sourceUrl: r.source_url, license: r.license, note: r.notes,
    };
  });
  const count = (f: (r: ChecklistRow) => boolean) => rows.filter(f).length;
  const summary: ChecklistSummary = {
    total: rows.length,
    ingested: count((r) => r.status === "ingested"),
    haveFile: count((r) => r.status === "have-file"),
    missing: count((r) => r.status === "missing"),
    failed: count((r) => r.status === "failed"),
    autoPending: count((r) => r.status === "auto-pending"),
    byTier: [1, 2, 3].map((tier) => ({
      tier,
      total: count((r) => r.tier === tier),
      ingested: count((r) => r.tier === tier && r.status === "ingested"),
      missing: count((r) => r.tier === tier && r.status === "missing"),
      haveFile: count((r) => r.tier === tier && r.status === "have-file"),
    })),
    byCategory: [...new Set(rows.map((r) => r.category))].sort().map((category) => ({
      category,
      total: count((r) => r.category === category),
      ingested: count((r) => r.category === category && r.status === "ingested"),
      missing: count((r) => r.category === category && r.status === "missing"),
    })),
  };
  return { summary, rows };
}

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

/** Writes knowledge/CHECKLIST.md and knowledge/CHECKLIST.csv (repo knowledge folder); returns the paths. */
export async function writeChecklistFiles(knowledgeDir: string): Promise<{ md: string; csv: string; summary: ChecklistSummary }> {
  const { summary, rows } = await buildChecklist();
  const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
  const icon: Record<ChecklistStatus, string> = { ingested: "✅", partial: "🟡", failed: "❌", "have-file": "📥", missing: "⬜", "auto-pending": "⏳" };
  const md: string[] = [
    "# Reading list — progress checklist",
    "",
    `_Generated ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC by \`npm run knowledge:checklist\`. Do not edit by hand._`,
    "",
    `**${summary.ingested}/${summary.total} ingested** (${pct(summary.ingested, summary.total)}%) · ${summary.haveFile} files present but not ingested yet · **${summary.missing} still to acquire** · ${summary.failed} failed · ${summary.autoPending} auto-download pending`,
    "",
    "| Tier | Total | Ingested | File present | Still to acquire |",
    "|---|---|---|---|---|",
    ...summary.byTier.map((t) => `| ${t.tier} | ${t.total} | ${t.ingested} | ${t.haveFile} | ${t.missing} |`),
    "",
    "Legend: ✅ ingested · 📥 file present, run `npm run ingest:folder` · ⬜ not yet acquired · ❌ failed (see error) · 🟡 partial · ⏳ will download on `npm run ingest`",
    "",
  ];
  const todo = rows.filter((r) => r.status === "missing");
  md.push(`## Still to acquire (${todo.length}) — drop each into \`knowledge/sources/\``, "", "| Tier | Title | Author | Category | File name |", "|---|---|---|---|---|");
  for (const r of todo) md.push(`| ${r.tier ?? "—"} | ${r.title.replace(/\|/g, "\\|")} | ${(r.author ?? "").replace(/\|/g, "\\|")} | ${r.category} | \`${r.expectedFilename ?? `${r.id}.epub`}\` |`);
  const problems = rows.filter((r) => r.status === "failed" || r.status === "partial");
  if (problems.length) {
    md.push("", `## Needs attention (${problems.length})`, "", "| Title | Status | Reason |", "|---|---|---|");
    for (const r of problems) md.push(`| ${r.title.replace(/\|/g, "\\|")} | ${r.status} | ${(r.error ?? "").replace(/\|/g, "\\|").slice(0, 200)} |`);
  }
  md.push("", `## Done (${summary.ingested})`, "");
  for (const r of rows.filter((x) => x.status === "ingested")) md.push(`- ✅ ${r.title}${r.author ? ` — ${r.author}` : ""} (${r.chunks} chunks)`);
  const csv = [
    ["id", "title", "author", "category", "tier", "route", "status", "expected_filename", "local_file", "chunks", "error"].join(","),
    ...rows.map((r) => [r.id, r.title, r.author, r.category, r.tier, r.route, r.status, r.expectedFilename, r.localFile, r.chunks, r.error].map(csvCell).join(",")),
  ].join("\n");
  const mdPath = path.join(knowledgeDir, "CHECKLIST.md");
  const csvPath = path.join(knowledgeDir, "CHECKLIST.csv");
  try {
    fs.writeFileSync(mdPath, md.join("\n") + "\n");
    fs.writeFileSync(csvPath, csv + "\n");
  } catch {
    // read-only knowledge dir (some deployments): fall back to the data/exports folder
    const alt = dataPaths().exports;
    fs.mkdirSync(alt, { recursive: true });
    fs.writeFileSync(path.join(alt, "CHECKLIST.md"), md.join("\n") + "\n");
    fs.writeFileSync(path.join(alt, "CHECKLIST.csv"), csv + "\n");
    return { md: path.join(alt, "CHECKLIST.md"), csv: path.join(alt, "CHECKLIST.csv"), summary };
  }
  return { md: mdPath, csv: csvPath, summary };
}
