/**
 * Knowledge ingestion CLI.
 *   npm run ingest:folder [-- --dry-run --unknown private|public|skip --accept-fuzzy --retry-failed --concurrency 2 --dir <path>]
 *       scan knowledge/sources/, match files to the reading list, ingest what is new/changed (idempotent, resumable)
 *   npm run ingest -- compact [--drop-cache] [--reindex]   vacuum/analyse after a bulk ingest (optionally drop the embedding cache; --reindex rebuilds the HNSW index — do this after deleting many books)
 *   npm run ingest:contextual -- --id <id|manifest-id> [--yes]   add contextual-retrieval prefixes to a source: prints the cost ESTIMATE first, runs only with --yes
 *   npm run ingest:watch [-- --once]   run the knowledge-folder watcher in the foreground (the app runs it automatically; --once = a single poll)
 *   npm run knowledge:checklist   write knowledge/CHECKLIST.md + CHECKLIST.csv (what you still need to acquire)
 *   npm run ingest [-- --seed | --all | --id <id> | --tier <n> | --category <c> | --limit <n> | --force]   sync manifest, ingest AUTO-downloadable sources (idempotent)
 *   npm run ingest:source -- --file <path> | --id <manifest-id|uuid> | --url <https://…>   [--visibility PUBLIC|USER_PRIVATE --category x --title x --author x]
 *   npm run ingest:rebuild      clear all chunks/vectors and re-ingest everything
 *   npm run ingest:validate     consistency checks (non-zero exit on problems)
 *   npm run ingest:stats        corpus statistics
 */
import { env } from "@/server/config";
import { closePool, query, queryOne, queryRows } from "@/server/db";
import { runMigrations } from "@/server/db/migrate";
import {
  ingestSource, knowledgeStats, loadManifest, rebuildAll, registerLocalFile, registerUrl, syncManifest, validateIndex,
  processIngestionQueue, scanFolder, writeChecklistFiles, type IngestResult, type FileOutcome, type ScanProgress,
  contextualEstimate, enableContextual, reindexVectors, watcherTick, watcherDetails,
} from "@/server/rag";
import path from "node:path";

try {
  process.loadEnvFile(".env");
} catch {
  /* env already provided (Docker) */
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}
const has = (args: string[], name: string) => args.includes(`--${name}`);

function report(title: string, r: IngestResult): void {
  const icon = r.status === "failed" ? "✗" : r.status === "partial" ? "~" : r.status === "skipped" ? "=" : "✓";
  const label = r.status === "skipped" && r.chunks ? "up to date" : r.status;
  console.log(`  ${icon} ${title}: ${label}${r.chunks ? ` (${r.embedded}/${r.chunks} chunks embedded)` : ""}${r.error ? ` — ${r.error}` : ""}`);
}

async function resolveSource(idArg: string): Promise<string> {
  const row = await queryOne<{ id: string }>("SELECT id FROM knowledge_sources WHERE manifest_id = $1 OR id::text = $1", [idArg]);
  if (!row) throw new Error(`No knowledge source with id "${idArg}". Run \`npm run ingest:stats\` or check knowledge/manifest.yaml.`);
  return row.id;
}

async function waitForQueue(): Promise<void> {
  for (;;) {
    await processIngestionQueue();
    const r = await queryOne<{ n: string }>("SELECT count(*) AS n FROM ingestion_jobs WHERE status IN ('queued','running')");
    if (Number(r!.n) === 0) return;
    await new Promise((res) => setTimeout(res, 1500));
  }
}

async function main() {
  const [cmd = "ingest", ...args] = process.argv.slice(2);
  await runMigrations(() => undefined);

  if (cmd === "stats") {
    const s = await knowledgeStats();
    console.log(`Sources: ${s.sources} (${s.ingestedSources} ingested) · documents: ${s.documents} · chunks: ${s.chunks} (${s.embeddedPercent}% embedded, ${s.privateChunks} private)`);
    console.log("\nBy acquisition/ingestion status:");
    for (const r of s.byStatus) console.log(`  ${r.acquisition.padEnd(13)} ${r.ingestion.padEnd(13)} ${r.count}`);
    console.log("\nBy category:");
    for (const r of s.byCategory) console.log(`  ${r.category.padEnd(18)} ${String(r.sources).padStart(3)} sources  ${String(r.chunks).padStart(6)} chunks`);
    console.log("\nJobs:", JSON.stringify(s.jobs));
    return;
  }

  if (cmd === "validate") {
    const v = await validateIndex();
    console.log(`Checked ${v.checked.sources} sources, ${v.checked.documents} documents, ${v.checked.chunks} chunks.`);
    if (v.ok) return void console.log("✓ index is consistent");
    for (const p of v.problems) console.log(`✗ ${p.code}: ${p.count} — ${p.detail}`);
    process.exitCode = 1;
    return;
  }

  if (cmd === "rebuild") {
    await syncManifest();
    if (!env().OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is required to rebuild embeddings.");
    const { queued } = await rebuildAll();
    console.log(`Cleared the index; re-ingesting ${queued} source(s)…`);
    await waitForQueue();
    const s = await knowledgeStats();
    console.log(`Done: ${s.documents} documents, ${s.chunks} chunks (${s.embeddedPercent}% embedded).`);
    process.exitCode = s.embeddedPercent < 100 || Object.keys(s.jobs).includes("failed") ? 1 : 0;
    return;
  }

  if (cmd === "source") {
    if (!env().OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is required to embed documents.");
    await syncManifest();
    const vis = flag(args, "visibility") as "PUBLIC" | "USER_PRIVATE" | undefined;
    const opts = { visibility: vis, category: flag(args, "category"), title: flag(args, "title"), author: flag(args, "author") };
    const file = flag(args, "file");
    const url = flag(args, "url");
    const id = flag(args, "id");
    const sourceId = file ? await registerLocalFile(file, opts) : url ? await registerUrl(url, opts) : id ? await resolveSource(id) : null;
    if (!sourceId) throw new Error("Usage: ingest:source -- --file <path> | --id <manifest-id> | --url <https://…>");
    // registerLocalFile/registerUrl may have queued a background job: wait for it so the CLI reports the real outcome.
    await waitForQueue();
    const r = await ingestSource(sourceId, { force: has(args, "force") });
    const s = await queryOne<{ title: string }>("SELECT title FROM knowledge_sources WHERE id = $1", [sourceId]);
    report(s?.title ?? sourceId, r);
    process.exitCode = r.status === "failed" ? 1 : 0;
    return;
  }

  if (cmd === "contextual") {
    const idArg = flag(args, "id");
    if (!idArg) throw new Error("Usage: ingest:contextual -- --id <manifest-id|uuid> [--yes]");
    const id = await resolveSource(idArg);
    const e = await contextualEstimate(id);
    console.log(`${e.title}: ${e.chunks.toLocaleString()} chunk(s) still need a context prefix (${e.chunksWithPrefix.toLocaleString()} already have one).`);
    console.log(`Estimated cost ≈ $${e.usd === undefined ? "unavailable (configure provider prices)" : e.usd.toFixed(2)} (${(e.inputTokens / 1e6).toFixed(2)}M input + ${(e.outputTokens / 1e6).toFixed(2)}M output tokens).`);
    console.log(e.note);
    if (!has(args, "yes")) return void console.log("\nNothing was spent. Re-run with --yes to index with contextual retrieval.");
    if (!env().OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is required.");
    await enableContextual(id);
    await waitForQueue();
    const s = await queryOne<{ ingestion_status: string; last_error: string | null }>("SELECT ingestion_status, last_error FROM knowledge_sources WHERE id = $1", [id]);
    console.log(`Done: ${s?.ingestion_status}${s?.last_error ? ` — ${s.last_error}` : ""}`);
    process.exitCode = s?.ingestion_status === "ingested" ? 0 : 1;
    return;
  }

  if (cmd === "watch") {
    if (!env().OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is required to embed documents.");
    const once = has(args, "once");
    const show = async () => {
      const r = await watcherTick({ force: once });
      const d = await watcherDetails(5);
      if (r.outcomes.length) for (const o of r.outcomes) console.log(`  ${o.status.padEnd(10)} ${o.path}${o.message ? ` — ${o.message}` : ""}`);
      if (once) console.log(`Scanned ${r.scanned} file(s); ${r.pending} still settling. Last scan: ${d.lastScanAt ?? "never"}`);
    };
    if (once) {
      await show();
      await new Promise((r) => setTimeout(r, 1500)); // a second look: files seen for the first time become stable
      await show();
      return;
    }
    console.log(`Watching knowledge/sources every ${env().KNOWLEDGE_WATCH_INTERVAL_S}s — Ctrl+C to stop.`);
    for (;;) {
      await show().catch((e) => console.error(`  error: ${(e as Error).message}`));
      await new Promise((r) => setTimeout(r, env().KNOWLEDGE_WATCH_INTERVAL_S * 1000));
    }
  }

  if (cmd === "compact") {
    // After a big bulk ingest: optionally drop the embedding cache (it only saves money on re-embedding identical text and holds a second copy
    // of every vector — ~28% of corpus storage) and vacuum/analyse so the planner and HNSW index are in good shape.
    const mb = (n: string | number) => `${(Number(n) / 1048576).toFixed(1)} MB`;
    const sizes = async () => (await queryOne<{ chunks: string; emb: string; cache: string; db: string }>("SELECT pg_total_relation_size('knowledge_chunks') AS chunks, pg_total_relation_size('embeddings') AS emb, pg_total_relation_size('embedding_cache') AS cache, pg_database_size(current_database()) AS db"))!;
    const before = await sizes();
    if (has(args, "drop-cache")) await query("TRUNCATE embedding_cache");
    await query("VACUUM (ANALYZE) knowledge_chunks");
    await query("VACUUM (ANALYZE) embeddings");
    if (has(args, "reindex")) {
      console.log("Rebuilding the HNSW vector index (REINDEX CONCURRENTLY — searches keep working)…");
      const r = await reindexVectors();
      console.log(`  done in ${(r.ms / 1000).toFixed(1)}s (embeddings ${mb(r.before)} → ${mb(r.after)})`);
    }
    const after = await sizes();
    console.log(`chunks ${mb(before.chunks)} → ${mb(after.chunks)} · embeddings ${mb(before.emb)} → ${mb(after.emb)} · embedding_cache ${mb(before.cache)} → ${mb(after.cache)} · database ${mb(before.db)} → ${mb(after.db)}`);
    if (!has(args, "drop-cache")) console.log("Tip: --drop-cache also empties the embedding cache (re-embedding identical text would then cost API calls again).");
    if (!has(args, "reindex")) console.log("Tip: after deleting many books, --reindex rebuilds the vector index so it stops carrying dead entries.");
    return;
  }

  if (cmd === "checklist") {
    await syncManifest();
    const { md, csv, summary } = await writeChecklistFiles(path.resolve(env().KNOWLEDGE_DIR));
    console.log(`Reading list: ${summary.ingested}/${summary.total} ingested · ${summary.haveFile} file(s) present, not ingested · ${summary.missing} still to acquire · ${summary.failed} failed`);
    for (const t of summary.byTier) console.log(`  tier ${t.tier}: ${t.ingested}/${t.total} ingested, ${t.haveFile} present, ${t.missing} to acquire`);
    console.log(`Wrote ${path.relative(process.cwd(), md)} and ${path.relative(process.cwd(), csv)}`);
    return;
  }

  if (cmd === "folder") {
    const dry = has(args, "dry-run");
    if (!dry && !env().OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is required to embed documents (use --dry-run to only preview).");
    const unknown = (flag(args, "unknown") ?? "private") as "private" | "public" | "skip";
    if (!["private", "public", "skip"].includes(unknown)) throw new Error("--unknown must be private, public or skip");
    const fmt = (s: number | null) => (s === null ? "…" : s >= 90 ? `${Math.round(s / 60)} min` : `${s}s`);
    const tty = process.stdout.isTTY;
    let lastLine = 0;
    const onProgress = (p: ScanProgress) => {
      if (!p.total) return;
      const line = `[${p.done}/${p.total}] ETA ${fmt(p.etaSeconds)} · ${p.current.map((c) => path.basename(c)).join(", ").slice(0, 70)}`;
      if (tty) process.stdout.write(`\r\x1b[K${line}`);
      else if (Date.now() - lastLine > 5000 || p.done === p.total) {
        console.log(line);
        lastLine = Date.now();
      }
    };
    console.log(`${dry ? "Previewing" : "Scanning"} ${flag(args, "dir") ?? "knowledge/sources"} …`);
    const report = await scanFolder({
      dir: flag(args, "dir"), unknown, acceptFuzzy: has(args, "accept-fuzzy"), retryFailed: has(args, "retry-failed"), dryRun: dry,
      concurrency: flag(args, "concurrency") ? Number(flag(args, "concurrency")) : 2, onProgress,
    });
    if (tty) process.stdout.write("\r\x1b[K");
    const icon: Record<string, string> = { added: "✓", updated: "↻", partial: "~", unchanged: "=", duplicate: "≡", ambiguous: "?", failed: "✗", unsupported: "✗", skipped: "-" };
    const order = ["failed", "unsupported", "ambiguous", "partial", "duplicate", "added", "updated", "unchanged", "skipped"];
    const sorted = [...report.outcomes].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
    for (const o of sorted as FileOutcome[]) {
      const how = o.matchedBy && o.matchedBy !== "none" ? ` [matched by ${o.matchedBy}${o.matchScore && o.matchScore < 1 ? ` ${o.matchScore}` : ""}]` : "";
      console.log(`  ${icon[o.status]} ${o.status.padEnd(11)} ${o.path}${o.title ? `  →  ${o.title}` : ""}${how}${o.chunks ? ` (${o.chunks} chunks)` : ""}`);
      if (o.message && ["failed", "unsupported", "ambiguous", "duplicate", "partial"].includes(o.status)) console.log(`      ${o.errorCode ? `[${o.errorCode}] ` : ""}${o.message}`);
      for (const c of o.candidates ?? []) if (o.status === "ambiguous") console.log(`      candidate: ${c.id} — ${c.title} (${c.score})`);
      for (const w of o.warnings ?? []) console.log(`      note: ${w}`);
    }
    const c = report.counts;
    console.log(`\n${report.files} file(s): ${Object.entries(c).map(([k, v]) => `${v} ${k}`).join(" · ") || "nothing to do"}${dry ? " (dry run — nothing changed)" : ""}`);
    console.log(`${report.stillMissing} reading-list title(s) still without a file — see \`npm run knowledge:checklist\`.`);
    if (!dry) {
      const s = await knowledgeStats();
      console.log(`Corpus: ${s.documents} documents, ${s.chunks} chunks (${s.embeddedPercent}% embedded).`);
    }
    process.exitCode = (c.failed ?? 0) + (c.unsupported ?? 0) > 0 ? 2 : 0; // 2 = finished, but some files need your attention
    return;
  }

  if (cmd === "ingest") {
    const seedOnly = has(args, "seed");
    const sync = await syncManifest();
    console.log(`Manifest synced: ${sync.total} entries (${sync.created} new).`);
    if (!env().OPENAI_API_KEY) {
      console.log("OPENAI_API_KEY is not set — skipping ingestion (embeddings need it). The app still works with zero documents.");
      return;
    }
    let ids: string[] | null = null;
    const idArg = flag(args, "id");
    if (idArg) ids = [await resolveSource(idArg)];
    else if (seedOnly) {
      const seeds = loadManifest().filter((e) => e.seed && e.acquisition_status === "available").map((e) => e.id);
      ids = (await queryRows<{ id: string }>("SELECT id FROM knowledge_sources WHERE manifest_id = ANY($1::text[])", [seeds])).map((r) => r.id);
    }
    const force = has(args, "force");
    const tier = flag(args, "tier") ? Number(flag(args, "tier")) : null; // up to and including this tier
    const category = flag(args, "category") ?? null;
    const limit = flag(args, "limit") ? Number(flag(args, "limit")) : null;
    const rows = await queryRows<{ id: string; title: string }>(
      `SELECT id, title FROM knowledge_sources
       WHERE acquisition_status IN ('available','downloaded') AND ($1::uuid[] IS NULL OR id = ANY($1::uuid[]))
         AND ($2::boolean OR ingestion_status <> 'ingested')
         AND ($3::int IS NULL OR COALESCE(tier, 3) <= $3) AND ($4::text IS NULL OR category = $4)
         AND NOT (manifest_id IS NOT NULL AND acquisition_status = 'needs_upload')
       ORDER BY COALESCE(tier, 3), priority, title LIMIT COALESCE($5::int, 100000)`,
      [ids, force, tier, category, limit],
    );
    if (!rows.length) return void console.log(seedOnly ? "Seed corpus already ingested." : "Nothing to ingest — every available source is already indexed. (Use --force to re-ingest.)");
    console.log(`Ingesting ${rows.length} source(s)…`);
    let failed = 0;
    for (const r of rows) {
      const res = await ingestSource(r.id, { force });
      report(r.title, res);
      if (res.status === "failed") failed++;
    }
    const s = await knowledgeStats();
    console.log(`Corpus: ${s.documents} documents, ${s.chunks} chunks (${s.embeddedPercent}% embedded).`);
    // Background seeding on first start must never fail the container; interactive runs report failures.
    if (failed && !seedOnly) process.exitCode = 1;
    return;
  }

  throw new Error(`Unknown command "${cmd}". Use: ingest | folder | watch | contextual | checklist | compact | source | rebuild | validate | stats`);
}

main()
  .then(() => closePool())
  .catch(async (e) => {
    console.error(e instanceof Error ? e.message : e);
    await closePool().catch(() => undefined);
    process.exit(1);
  });
