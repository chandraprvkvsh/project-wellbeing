import dns from "node:dns/promises";
import net from "node:net";

/**
 * SSRF defences for "Add from URL" / downloads. Two layers:
 *   1. assertPublicUrl(): scheme/credentials/port/hostname rules + every resolved address must be public.
 *   2. the HTTP client pins the connection to an address validated at connect time (see httpGet in download.ts), so a DNS
 *      answer that changes between the check and the connection (DNS rebinding) cannot reach the private network.
 */

const ALLOWED_PORTS = new Set([80, 443, 8080, 8443]);

type V4Rule = [string, number];
// [network, prefixLength]
const BLOCKED_V4: V4Rule[] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local incl. cloud metadata 169.254.169.254
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];

const v4ToInt = (ip: string): number => ip.split(".").reduce((n, p) => n * 256 + Number(p), 0);

function blockedV4(ip: string): boolean {
  const n = v4ToInt(ip);
  return BLOCKED_V4.some(([net_, bits]) => {
    const base = v4ToInt(net_);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((base & mask) >>> 0);
  });
}

/** Expands an IPv6 literal (compressed, embedded-IPv4 tail, zone id) into 8 16-bit groups, or null if malformed. */
export function expandV6(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    if (!net.isIPv4(tail[1])) return null;
    const [a, b, c, d] = tail[1].split(".").map(Number);
    s = s.slice(0, -tail[1].length) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0 || (halves.length === 2 && missing < 1)) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...rest];
  if (groups.length !== 8) return null;
  const out = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return out.some(Number.isNaN) ? null : out;
}

const v4FromGroups = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

function blockedV6(ip: string): boolean {
  const g = expandV6(ip);
  if (!g) return true; // unparseable ⇒ refuse
  const [a, b, c, d, e, f, h, i] = g;
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && h === 0 && i === 1) return true; // ::1
  if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((a & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((a & 0xff00) === 0xff00) return true; // multicast
  if (a === 0x2001 && b === 0x0db8) return true; // documentation
  if (a === 0x2001 && b === 0) return true; // Teredo (embeds an IPv4 address)
  if (a === 0x0100 && b === 0 && c === 0 && d === 0) return true; // discard prefix
  // IPv4-mapped / compatible ::ffff:a.b.c.d and ::a.b.c.d → judge the embedded IPv4
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0xffff || f === 0)) return blockedV4(v4FromGroups(h, i));
  // NAT64 64:ff9b::/96 and 6to4 2002::/16 embed an IPv4 address too
  if (a === 0x64 && b === 0xff9b) return blockedV4(v4FromGroups(g[6], g[7]));
  if (a === 0x2002) return blockedV4(v4FromGroups(b, c));
  return false;
}

/** true when the address must never be fetched (loopback, private, link-local, metadata, multicast, reserved, malformed). */
export function isBlockedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, "");
  if (net.isIPv4(clean)) return blockedV4(clean);
  if (net.isIPv6(clean) || clean.includes(":")) return blockedV6(clean);
  return true;
}

const BLOCKED_NAMES = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|private|home\.arpa|localdomain)$/i;

/** Validates a URL string for outbound fetching. Returns the parsed URL and the resolved public addresses. */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("That does not look like a valid URL");
  }
  if (!["http:", "https:"].includes(u.protocol)) throw new Error(`Unsupported URL scheme: ${u.protocol}`);
  if (u.username || u.password) throw new Error("URLs with credentials are not allowed");
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  const portOk = ALLOWED_PORTS.has(port);
  const portError = () => new Error(`Refusing to fetch port ${port} (only 80, 443, 8080 and 8443 are allowed)`);
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host) throw new Error("URL has no host");
  // Say WHY first: a local/private target is the more useful explanation than its port.
  if (net.isIP(host) || host.includes(":")) {
    if (isBlockedIp(host)) throw new Error("Refusing to fetch a private network address");
    if (!portOk) throw portError();
    return u;
  }
  if (BLOCKED_NAMES.test(host) || host === "metadata.google.internal") throw new Error("Refusing to fetch a local address");
  if (!host.includes(".")) throw new Error("Refusing to fetch a single-label (intranet) host name");
  if (!portOk) throw portError();
  let addrs: Array<{ address: string }>;
  try {
    addrs = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error(`Could not resolve ${host}`);
  }
  if (!addrs.length || addrs.some((a) => isBlockedIp(a.address))) throw new Error("Refusing to fetch a private network address");
  return u;
}
