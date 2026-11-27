// The logger is created lazily on first use; configure verbose logging BEFORE any code logs.
process.env.LOG_LEVEL = "debug";
process.env.LOG_CONTENT = "false";
process.env.OPENAI_API_KEY = "sk-test-LOGSECRET-0123456789abcdefghijklmnop"; // gitleaks:allow (synthetic canary: proves keys never reach logs)

import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dataPaths, resetEnvCache } from "@/server/config";
import { closePool } from "@/server/db";
import { flushLogs } from "@/server/log";
import { createMemory } from "@/server/memory/store";
import { saveContextDoc } from "@/server/context/docs";
import { exportToBuffer, importExportZip } from "@/server/data";
import { runChat } from "@/server/orchestrator";
import { POST as memoriesPOST } from "@/app/api/memories/route";
import { PUT as settingsPUT } from "@/app/api/settings/route";
import { collect, makeDeps } from "../helpers/chat-fakes";
import { resetPersonalData } from "../helpers/reset";

const MARK = "ZETA-PRIVATE-MARKER-7788";
const KEY = process.env.OPENAI_API_KEY!;

beforeAll(async () => {
  resetEnvCache();
  await resetPersonalData();
});
afterAll(() => closePool());

describe("J. logs never contain user content or secrets", () => {
  it("exercising chat, memory, context, export/import, validation errors and a failing AI call writes no private text to app.log", async () => {
    // chat (success)
    const { deps } = makeDeps({ answer: [`Here is advice about ${MARK}. `, "Done [K1]."], knowledge: [{ id: "c1", label: "", type: "BOOK", source: { title: "Book" }, content: `A passage mentioning ${MARK}`, relevance: 0.9, authority: 0.7, recency: 0.5, personalRelevance: 0.5, confidence: 0.8 }] });
    await collect((emit) => runChat({ message: `Tell me about ${MARK} please, this is private` }, emit, new AbortController().signal, "log-test", deps));
    // chat (AI failure path logs the error)
    const { deps: failing } = makeDeps({ failStream: Object.assign(new Error(`boom`), { code: "ai_unavailable" }) as never });
    await collect((emit) => runChat({ message: `Another ${MARK} message here` }, emit, new AbortController().signal, "log-test-2", failing)).catch(() => undefined);
    // memory / context
    await createMemory({ content: `User secret fact ${MARK}` });
    await saveContextDoc("career", `# Career\n\n${MARK} lives here.\n`, { source: "manual" });
    // export + import
    const zip = await exportToBuffer();
    await importExportZip(zip).catch(() => undefined);
    // HTTP layer: validation error with private text in the body, and a rejected settings change
    await memoriesPOST(new NextRequest("http://localhost/api/memories", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: MARK, rogue: MARK }) }));
    await settingsPUT(new NextRequest("http://localhost/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ timezone: MARK }) }));

    flushLogs();
    await new Promise((r) => setTimeout(r, 400));
    const dir = dataPaths().logs;
    const logs = fs.readdirSync(dir).filter((f) => f.startsWith("app.log")).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
    expect(logs.length).toBeGreaterThan(500); // it really logged (debug level)
    expect(logs).not.toContain(MARK);
    expect(logs).not.toContain("LOGSECRET");
    expect(logs).not.toContain(KEY);
    expect(logs).toContain("chat complete"); // structured metadata is present
  });
});
