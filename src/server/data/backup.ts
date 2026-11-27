import fs from "node:fs/promises";
import path from "node:path";
import { dataPaths, env } from "@/server/config";
import { logger } from "@/server/log";
import { writeExportFile } from "@/server/data/export";

/** How many timestamped backups to keep (env BACKUP_KEEP, default 10); older ones are pruned after each new backup. */
export const BACKUP_RETENTION = 10;
export const backupKeep = () => Math.max(1, env().BACKUP_KEEP || BACKUP_RETENTION);
const BACKUP_RE = /^project-wellbeing-backup-[\dT\-Z]+\.zip$/;

export async function createBackup(): Promise<{ path: string; name: string; bytes: number; pruned: number }> {
  const dir = dataPaths().backups;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const r = await writeExportFile(dir, `project-wellbeing-backup-${stamp}.zip`);
  const pruned = await pruneBackups(backupKeep());
  logger().info({ bytes: r.bytes, pruned }, "backup created");
  return { path: r.path, name: path.basename(r.path), bytes: r.bytes, pruned };
}

export async function listBackups(): Promise<Array<{ name: string; bytes: number; createdAt: string }>> {
  const dir = dataPaths().backups;
  let names: string[] = [];
  try {
    names = (await fs.readdir(dir)).filter((n) => BACKUP_RE.test(n));
  } catch {
    return [];
  }
  const out = await Promise.all(
    names.map(async (name) => {
      const st = await fs.stat(path.join(dir, name));
      return { name, bytes: st.size, createdAt: st.mtime.toISOString() };
    }),
  );
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function pruneBackups(keep: number): Promise<number> {
  const all = await listBackups();
  const stale = all.slice(Math.max(keep, 1));
  for (const b of stale) await fs.unlink(path.join(dataPaths().backups, b.name)).catch(() => undefined);
  return stale.length;
}
