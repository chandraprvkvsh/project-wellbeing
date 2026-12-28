import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { resetEnvCache } from "@/server/config";
import { closePool } from "@/server/db";
import { GET as statsRoute } from "@/app/api/data/stats/route";
import { POST as clearRoute } from "@/app/api/data/clear-vectors/route";
import { GET as chunkRoute } from "@/app/api/knowledge/chunks/[id]/route";
import { GET as conversationRoute } from "@/app/api/conversations/[id]/route";
import { req, useOfflineAI } from "./data-helpers";

beforeAll(() => useOfflineAI(""));
afterEach(() => {
  delete process.env.ALLOWED_HOSTS;
  resetEnvCache();
});
afterAll(() => closePool());

describe("API host allowlist (DNS-rebinding defence)", () => {
  it.each(["localhost:3000", "127.0.0.1:3000", "[::1]:3000", "localhost"])("accepts loopback host %s", async (host) => {
    expect((await statsRoute(await req("GET", "/api/data/stats", undefined, { host }))).status).toBe(200);
  });
  it.each(["evil.example", "evil.example:3000", "localhost.evil.example", "127.0.0.1.evil.example:3000", "192.168.1.20:3000"])("rejects foreign host %s — even with a matching Origin", async (host) => {
    const res = await statsRoute(await req("GET", "/api/data/stats", undefined, { host }));
    expect(res.status).toBe(403);
    const write = await clearRoute(await req("POST", "/api/data/clear-vectors", { scope: "personal" }, { host, origin: `http://${host}` }));
    expect(write.status).toBe(403); // same-origin check alone would have passed this rebinding request
  });
  it("honours an explicit ALLOWED_HOSTS entry", async () => {
    process.env.ALLOWED_HOSTS = "wellbeing.lan:3000";
    resetEnvCache();
    expect((await statsRoute(await req("GET", "/api/data/stats", undefined, { host: "wellbeing.lan:3000" }))).status).toBe(200);
    expect((await statsRoute(await req("GET", "/api/data/stats", undefined, { host: "other.lan:3000" }))).status).toBe(403);
  });
});

describe("malformed identifiers", () => {
  it("are client errors (400), never 500s, and never reach SQL as anything but a parameter", async () => {
    for (const id of ["not-a-uuid", "1; DROP TABLE conversations", "%00", "../../etc/passwd"]) {
      const a = await chunkRoute(await req("GET", `/api/knowledge/chunks/x`), { params: Promise.resolve({ id }) });
      expect([400, 404, 422]).toContain(a.status);
      const b = await conversationRoute(await req("GET", `/api/conversations/x`), { params: Promise.resolve({ id }) });
      expect([400, 404, 422]).toContain(b.status);
    }
  });
});
