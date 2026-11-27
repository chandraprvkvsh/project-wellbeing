import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetEnvCache } from "@/server/config";
import { closePool, queryOne } from "@/server/db";
import { RESET_CONFIRMATION, resetPersonalData } from "@/server/data";
import { getPreference, setPreference, getSettings, updateSettings } from "@/server/settings";
import { POST as resetRoute } from "@/app/api/data/reset/route";
import { GET as statusGET } from "@/app/api/system/status/route";
import { POST as setupPOST } from "@/app/api/system/setup/route";
import { wipeAll } from "./data-helpers";

beforeAll(() => {
  process.env.OPENAI_API_KEY = "";
  resetEnvCache();
});
beforeEach(wipeAll);
afterAll(async () => {
  await wipeAll();
  await closePool();
});

const status = async () => (await statusGET(new NextRequest("http://localhost/api/system/status"))).json();
const postJson = (url: string, body: unknown) => new NextRequest(`http://localhost${url}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` }, body: JSON.stringify(body) });

describe("reset clears the first-run guide state", () => {
  it("setup.completed goes true → (reset) → false, via the HTTP route and the service; app settings survive", async () => {
    expect((await status()).setup.completed).toBe(false); // fresh install

    await setupPOST(postJson("/api/system/setup", { completed: true }));
    expect(await getPreference("setup")).toMatchObject({ completed: true });
    expect((await status()).setup).toMatchObject({ completed: true });
    await updateSettings({ ...(await getSettings()), debugMode: true }); // a setting that must survive the reset
    await setPreference("advice", { directness: "direct" });

    const res = await resetRoute(postJson("/api/data/reset", { confirm: RESET_CONFIRMATION }));
    expect(res.status).toBe(200);
    expect(await queryOne("SELECT 1 FROM preferences WHERE key = 'setup'")).toBeNull();
    expect(await queryOne("SELECT 1 FROM preferences WHERE key = 'advice'")).toBeNull();
    const after = await status();
    expect(after.setup).toEqual({ completed: false, completedAt: null }); // the guide shows again
    expect((await getSettings()).debugMode).toBe(true); // app settings are kept

    // and it can be completed again afterwards, then reset once more through the service
    await setupPOST(postJson("/api/system/setup", { completed: true }));
    expect((await status()).setup.completed).toBe(true);
    await resetPersonalData({ confirm: RESET_CONFIRMATION });
    expect((await status()).setup.completed).toBe(false);
  });
});
