import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvCache } from "@/server/config";
import { closePool } from "@/server/db";
import { updateSettings } from "@/server/settings";

/** The private-documents library is off unless enabled: every /api/knowledge route refuses before doing any work. */
const modules = import.meta.glob("/src/app/api/knowledge/**/route.ts");
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const ID = "11111111-1111-4111-8111-111111111111";
const pathOf = (file: string) => file.replace("/src/app", "").replace("/route.ts", "").replace("[id]", ID);

async function everyHandler() {
  const out: Array<{ name: string; call: () => Promise<Response> }> = [];
  for (const [file, load] of Object.entries(modules)) {
    const mod = (await load()) as Record<string, unknown>;
    for (const m of METHODS) {
      const h = mod[m] as undefined | ((req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>);
      if (!h) continue;
      const p = pathOf(file);
      const init = m === "GET" || m === "DELETE" ? {} : { body: JSON.stringify({ url: "https://example.org/a.txt", action: "scan" }), headers: { "content-type": "application/json" } };
      out.push({ name: `${m} ${p}`, call: () => h(new NextRequest(`http://localhost:3000${p}?q=test`, { method: m, ...init }), { params: Promise.resolve({ id: ID }) }) });
    }
  }
  return out;
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => { fetchSpy = vi.spyOn(globalThis, "fetch"); });
afterEach(async () => { fetchSpy.mockRestore(); vi.unstubAllEnvs(); resetEnvCache(); await updateSettings({ ragEnabled: true }); });
afterAll(() => closePool());

async function expectAllDisabled() {
  const handlers = await everyHandler();
  expect(handlers.length).toBeGreaterThanOrEqual(20);
  for (const h of handlers) {
    const res = await h.call();
    const body = await res.json();
    expect([404, 409], h.name).toContain(res.status);
    expect(body.error.code, h.name).toBe("library_disabled");
    expect(body.error.message, h.name).toMatch(/private documents library is off/i);
  }
  expect(fetchSpy).not.toHaveBeenCalled();
}

describe("library routes when the library is off", () => {
  it("refuse every route and method when ragEnabled is false (openai adapter)", async () => {
    await updateSettings({ ragEnabled: false });
    await expectAllDisabled();
  });
  it("refuse every route on a non-openai adapter, whatever the saved setting", async () => {
    await updateSettings({ ragEnabled: true });
    vi.stubEnv("AI_PROVIDER", "ollama"); resetEnvCache();
    await expectAllDisabled();
  });
  it("do not refuse once the library is enabled", async () => {
    await updateSettings({ ragEnabled: true });
    const res = await (await import("@/app/api/knowledge/sources/route")).GET(new NextRequest("http://localhost:3000/api/knowledge/sources"));
    expect(res.status).toBe(200);
  });
});
