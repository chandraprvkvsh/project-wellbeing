/** npm run import -- <export.zip>  → imports an export archive (idempotent). */
import fs from "node:fs";
import { closePool } from "@/server/db";
import { importExportZip } from "@/server/data";

try {
  process.loadEnvFile(".env");
} catch {
  /* env already provided (Docker) */
}

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error("Usage: npm run import -- <project-wellbeing-export.zip>");
  const r = await importExportZip(fs.readFileSync(file));
  console.log("Imported:", JSON.stringify(r.imported));
  for (const w of r.warnings) console.log("warning:", w);
}
main().then(() => closePool()).catch(async (e) => { console.error(e instanceof Error ? e.message : e); await closePool().catch(() => undefined); process.exit(1); });
