/**
 * Safety guard + setup for the E2E suite.
 *
 * The E2E suite runs against a REAL running stack (real OpenAI calls) and it creates test conversations, memories and context —
 * some specs even call the personal-data reset to start from a clean slate. So it must never run against an instance that holds
 * YOUR data. Refuse unless the instance is empty, or you explicitly opt in with E2E_ALLOW_WIPE=1 (which DELETES personal data).
 * Public knowledge (books) is never deleted.
 */
export default async function globalSetup() {
  const base = process.env.E2E_BASE_URL ?? "http://localhost:3000";
  let stats: { conversations?: number; memories?: number } | null = null;
  let status: { context?: { docsWithContent?: number } } | null = null;
  try {
    stats = await (await fetch(`${base}/api/data/stats`)).json();
    status = await (await fetch(`${base}/api/system/status`)).json();
  } catch {
    /* app not reachable yet — the tests will say so */
  }
  const hasPersonalData = (stats?.conversations ?? 0) > 0 || (stats?.memories ?? 0) > 0 || (status?.context?.docsWithContent ?? 0) > 0;
  if (hasPersonalData && process.env.E2E_ALLOW_WIPE !== "1") {
    throw new Error(
      `Refusing to run the E2E suite against ${base}: it holds personal data (conversations, memories or life context) and the suite ` +
        `creates test data and resets personal data. Run it against a fresh/disposable stack (e.g. ./start.sh with COMPOSE_PROJECT_NAME=pwtest, ` +
        `WEB_PORT=3300, DB_PORT=5543 and E2E_BASE_URL=http://localhost:3300), or, if you really want to wipe your personal data, set E2E_ALLOW_WIPE=1.`,
    );
  }
  try {
    await fetch(`${base}/api/system/setup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ completed: true }) });
  } catch {
    /* ignore */
  }
}
