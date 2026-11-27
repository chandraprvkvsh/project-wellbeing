import { NextResponse } from "next/server";
import pkg from "../../../../package.json";
import { aiConfigured, aiEnvConfig } from "@/server/ai/config";
import { query } from "@/server/db";
import { route } from "@/server/http";
import { diskStatus } from "@/server/util/disk";
import type { HealthResponse } from "@/shared/api";

export const dynamic = "force-dynamic";

/** GET /api/health — 200 when the DB and pgvector are reachable, 503 otherwise. Does not call OpenAI. */
export const GET = route(async () => {
  let db = false;
  let pgvector = false;
  let migrations = 0;
  try {
    await query("SELECT 1");
    db = true;
    pgvector = (await query("SELECT 1 FROM pg_extension WHERE extname = 'vector'")).rowCount === 1;
    migrations = Number((await query<{ n: string }>("SELECT count(*) AS n FROM schema_migrations")).rows[0]?.n ?? 0);
  } catch {
    /* reported through flags */
  }
  const cfg = aiEnvConfig();
  const disk = await diskStatus();
  const body: HealthResponse = {
    status: db && pgvector ? "ok" : "degraded",
    db,
    pgvector,
    migrations,
    openaiConfigured: aiConfigured(),
    model: cfg.model,
    embeddingModel: cfg.embeddingModel,
    version: pkg.version,
    disk: disk ? { freeMb: disk.freeMb, level: disk.level } : null,
  };
  return NextResponse.json(body, { status: body.status === "ok" ? 200 : 503 });
});
