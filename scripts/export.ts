/** npm run export [-- --out <dir-or-file.zip>]  → writes a full export zip (default: data/exports/). */
import path from "node:path";
import { dataPaths } from "@/server/config";
import { closePool } from "@/server/db";
import { writeExportFile } from "@/server/data";

try {
  process.loadEnvFile(".env");
} catch {
  /* env already provided (Docker) */
}

async function main() {
  const i = process.argv.indexOf("--out");
  const out = i >= 0 ? process.argv[i + 1] : undefined;
  const isFile = out?.toLowerCase().endsWith(".zip");
  const dir = out ? (isFile ? path.dirname(path.resolve(out)) : path.resolve(out)) : dataPaths().exports;
  const r = await writeExportFile(dir, isFile ? path.basename(out!) : undefined);
  console.log(`Exported ${JSON.stringify(r.counts)}\n→ ${r.path} (${(r.bytes / 1024).toFixed(1)} KiB). API keys and embeddings are not included.`);
}
main().then(() => closePool()).catch(async (e) => { console.error(e instanceof Error ? e.message : e); await closePool().catch(() => undefined); process.exit(1); });
