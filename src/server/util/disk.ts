import fs from "node:fs/promises";
import { dataPaths, env } from "@/server/config";
import { AppError } from "@/server/errors";

/**
 * Converts a statfs result to bytes. Node exposes `bsize` (the optimal I/O size, f_bsize) but not `f_frsize`, the unit in which
 * `blocks`/`bavail` are counted. They are equal on ordinary disks, but virtual/shared filesystems (Docker Desktop's virtiofs,
 * NFS, FUSE) report a large I/O size (e.g. 1 MiB) while counting 4 KiB blocks — multiplying by it inflates free space ~256×
 * and would make every disk guard blind. Real fragment sizes never exceed 64 KiB, so a larger `bsize` means "I/O hint": use 4 KiB.
 */
export function statfsBytes(s: { bsize: number | bigint; bavail: number | bigint; blocks: number | bigint }): { free: number; total: number } {
  const raw = Number(s.bsize);
  const unit = raw > 65536 ? 4096 : raw;
  return { free: Number(s.bavail) * unit, total: Number(s.blocks) * unit };
}

export interface DiskStatus {
  freeBytes: number;
  totalBytes: number;
  freeMb: number;
  /** ok ≥ warn threshold; low < warn threshold (3 GB default); critical < floor (500 MB default). */
  level: "ok" | "low" | "critical";
  floorMb: number;
  warnMb: number;
}

/**
 * Free space of the disk that really holds your data. On Docker Desktop the container's root (and /app/data itself) is a
 * virtual overlay that reports the Docker VM's disk (hundreds of GB), not your computer's — only the bind-mounted data
 * folders report the host's true free space. So when no directory is given we measure every writable data folder and
 * return the SMALLEST free value (null when none can be read).
 */
export async function freeDiskBytes(dir?: string): Promise<{ free: number; total: number } | null> {
  const p = dataPaths();
  const dirs = dir ? [dir] : [p.uploads, p.logs, p.context, p.knowledge, p.root];
  let best: { free: number; total: number } | null = null;
  for (const d of dirs) {
    try {
      await fs.mkdir(d, { recursive: true });
      const s = await fs.statfs(d);
      const cur = statfsBytes(s);
      if (!best || cur.free < best.free) best = cur;
    } catch {
      /* unreadable folder: skip */
    }
  }
  return best;
}

export async function diskStatus(dir?: string): Promise<DiskStatus | null> {
  const d = await freeDiskBytes(dir);
  if (!d) return null;
  const floorMb = env().MIN_FREE_DISK_MB;
  const warnMb = env().WARN_FREE_DISK_MB;
  const freeMb = Math.floor(d.free / 1048576);
  return { freeBytes: d.free, totalBytes: d.total, freeMb, level: freeMb < floorMb ? "critical" : freeMb < warnMb ? "low" : "ok", floorMb, warnMb };
}

/**
 * Refuses a write-heavy operation when the disk is (nearly) full. `needBytes` is the operation's estimated output size;
 * the check requires needBytes + the configured floor to be free. Unknown free space never blocks.
 */
export async function assertDiskSpace(needBytes = 0, what = "this operation"): Promise<void> {
  const s = await diskStatus();
  if (!s) return;
  const needMb = Math.ceil(needBytes / 1048576);
  if (s.freeMb - needMb < s.floorMb) {
    throw new AppError(
      "disk_full",
      `Not enough free disk space for ${what}: ${s.freeMb} MB free, and at least ${s.floorMb + needMb} MB is needed. Free some space (Docker: \`docker system prune\`, delete old backups in data/backups) and try again. Your data is safe.`,
      { freeMb: s.freeMb, needMb, floorMb: s.floorMb },
    );
  }
}
