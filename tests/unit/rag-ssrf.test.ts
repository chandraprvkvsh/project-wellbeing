import dns from "node:dns";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertPublicUrl, httpGet } from "@/server/rag/download";
import { expandV6, isBlockedIp } from "@/server/rag/ssrf";

describe("isBlockedIp — private, loopback, link-local, metadata, reserved", () => {
  const blocked = [
    "0.0.0.0", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.255.255.254", "169.254.169.254", "169.254.0.1",
    "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.5", "192.168.1.1", "198.18.0.1", "198.19.255.255", "198.51.100.7", "203.0.113.9", "224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255",
    "::", "::1", "[::1]", "fc00::1", "fd12:3456:789a::1", "fe80::1", "fe80::abcd%eth0", "febf::1", "fec0::1", "ff02::1", "2001:db8::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "100::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.1.2.3", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:c0a8:0101", "::127.0.0.1", "64:ff9b::7f00:1", "64:ff9b::a00:1", "2002:7f00:1::", "2002:c0a8:101::1",
    "not-an-ip", "", "1.2.3", "999.1.1.1", "::g", "1:2:3:4:5:6:7:8:9",
  ];
  const allowed = ["1.1.1.1", "8.8.8.8", "93.184.216.34", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "198.17.255.255", "198.20.0.1", "223.255.255.255", "2606:4700:4700::1111", "2a00:1450:4001:81b::200e", "::ffff:8.8.8.8", "64:ff9b::808:808"];
  it.each(blocked)("blocks %s", (ip) => expect(isBlockedIp(ip)).toBe(true));
  it.each(allowed)("allows %s", (ip) => expect(isBlockedIp(ip)).toBe(false));
  it("expands IPv6 forms", () => {
    expect(expandV6("::1")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(expandV6("::ffff:1.2.3.4")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x0102, 0x0304]);
    expect(expandV6("1::")).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect(expandV6("1:2:3:4:5:6:7")).toBeNull();
    expect(expandV6("1::2::3")).toBeNull();
  });
});

describe("assertPublicUrl — adversarial URL table", () => {
  const rejected: Array<[string, RegExp]> = [
    ["http://localhost/", /local/i], ["http://LOCALHOST:8080/x", /local/i], ["http://localhost./", /local/i], ["http://foo.localhost/", /local/i], ["http://app.local/", /local/i],
    ["http://metadata.google.internal/computeMetadata/v1/", /local/i], ["http://db.internal/", /local/i], ["http://intranet/", /local|single/i], ["http://router.lan/", /local/i], ["http://nas.home.arpa/", /local/i],
    ["http://127.0.0.1/", /private/i], ["http://127.1/", /private/i], ["http://0/", /private/i], ["http://0.0.0.0/", /private/i], ["http://2130706433/", /private/i], ["http://0x7f000001/", /private/i], ["http://0177.0.0.1/", /private/i],
    ["http://017700000001/", /private/i], ["http://0x7f.0.0.1/", /private/i], ["http://127.0.0.1.nip.io@1.1.1.1/", /credentials/i],
    ["http://[::1]/", /private/i], ["http://[::ffff:127.0.0.1]/", /private/i], ["http://[::ffff:7f00:1]/", /private/i], ["http://[fd00::1]/", /private/i], ["http://[fe80::1]/", /private/i], ["http://[64:ff9b::7f00:1]/", /private/i],
    ["http://169.254.169.254/latest/meta-data/", /private/i], ["http://169.254.169.254.:80/", /private/i], ["http://10.0.0.5:8080/", /private/i], ["http://192.168.0.1/", /private/i], ["http://172.16.5.4/", /private/i], ["http://100.100.100.200/", /private/i],
    ["http://example.com:22/", /port/i], ["http://example.com:6379/", /port/i], ["https://example.com:9200/", /port/i], ["http://1.1.1.1:25/", /port/i],
    ["ftp://example.com/file", /scheme/i], ["file:///etc/passwd", /scheme/i], ["gopher://example.com/", /scheme/i], ["javascript:alert(1)", /scheme/i], ["data:text/plain,hi", /scheme/i],
    ["http://user:pass@example.com/", /credentials/i], ["https://token@example.com/", /credentials/i],
    ["not a url", /valid/i], ["", /valid/i], ["http://", /valid/i],
  ];
  it.each(rejected)("rejects %s", async (u, why) => {
    await expect(assertPublicUrl(u)).rejects.toThrow(why);
  });
  it("accepts public IP literals and standard ports", async () => {
    await expect(assertPublicUrl("https://1.1.1.1/")).resolves.toBeInstanceOf(URL);
    await expect(assertPublicUrl("http://8.8.8.8:8080/x")).resolves.toBeInstanceOf(URL);
    await expect(assertPublicUrl("https://[2606:4700:4700::1111]/")).resolves.toBeInstanceOf(URL);
  });
});

describe("connection pinning (DNS rebinding & direct loopback)", () => {
  let server: http.Server;
  let port: number;
  beforeAll(async () => {
    server = http.createServer((_, res) => res.end("secret-internal-data"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("never reads from a loopback server, even when asked for it by IP", async () => {
    await expect(httpGet(new URL(`http://127.0.0.1:${port}/`), { maxBytes: 1000, timeoutMs: 5000 })).rejects.toThrow(/private network/i);
  });

  it("never reads from a loopback server reached through a host name that resolves to loopback", async () => {
    await expect(httpGet(new URL(`http://localhost:${port}/`), { maxBytes: 1000, timeoutMs: 5000 })).rejects.toThrow(/private network|ECONN|EBLOCKED/i);
  });

  it("pins validation to the connection lookup and refuses a private or mixed DNS answer", async () => {
    const real = dns.lookup;
    let calls = 0;
    // A former public answer is irrelevant: the actual connection lookup must reject the current private answer.
    const spy = vi.spyOn(dns, "lookup").mockImplementation(((host: string, opts: unknown, cb: (...a: unknown[]) => void) => {
      calls++;
      const callback = typeof opts === "function" ? (opts as typeof cb) : cb;
      const list = [{ address: "127.0.0.1", family: 4 }];
      void host;
      callback(null, list);
    }) as unknown as typeof dns.lookup);
    try {
      await expect(httpGet(new URL(`http://rebind.example.test:${port}/`), { maxBytes: 1000, timeoutMs: 5000 })).rejects.toThrow();
      expect(calls).toBe(1); // The one connection-time lookup is the security boundary.
      // and a mixed answer (one public + one private address) is refused outright
      spy.mockImplementation(((_h: string, opts: unknown, cb: (...a: unknown[]) => void) => {
        (typeof opts === "function" ? (opts as typeof cb) : cb)(null, [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.7", family: 4 }]);
      }) as unknown as typeof dns.lookup);
      await expect(httpGet(new URL(`http://mixed.example.test:${port}/`), { maxBytes: 1000, timeoutMs: 5000 })).rejects.toThrow(/private network|EBLOCKED/i);
    } finally {
      spy.mockRestore();
      void real;
    }
  });
});
