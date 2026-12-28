import type { NextConfig } from "next";

const dev = process.env.NODE_ENV !== "production";
const buildCpus = process.env.PW_BUILD_CPUS;
if (buildCpus !== undefined && (!/^[1-9]\d*$/.test(buildCpus) || Number(buildCpus) > 64)) {
  throw new Error("PW_BUILD_CPUS must be an integer from 1 to 64 when set");
}
/**
 * Content-Security-Policy: everything is first-party. `connect-src 'self'` and `img-src 'self' data:` mean a
 * prompt-injected answer can't exfiltrate private context through image URLs or background requests.
 * (Next.js hydration needs inline scripts; dev additionally needs eval + websockets for HMR.)
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
  "media-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self'${dev ? " ws://localhost:* ws://127.0.0.1:*" : ""}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  ...(buildCpus ? { experimental: { cpus: Number(buildCpus) } } : {}),
  agentRules: false,
  poweredByHeader: false,
  // Native / node-only packages must not be bundled into route handlers.
  serverExternalPackages: ["pg", "pino", "unpdf", "mammoth", "sanitize-html", "cheerio", "jszip"],
  typescript: { ignoreBuildErrors: false },
  // Runtime data is private and may contain Postgres-owned unreadable directories.
  outputFileTracingExcludes: { "/*": ["./data/**/*", "./knowledge/sources/**/*"] },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Content-Security-Policy", value: csp },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
        ],
      },
    ];
  },
};

export default nextConfig;
