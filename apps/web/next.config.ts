import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Self-contained server for the container image.
  output: "standalone",
  // Workspace packages live outside apps/web; trace from the repo root so they're included.
  outputFileTracingRoot: path.join(import.meta.dirname, "../.."),
  turbopack: { root: path.join(import.meta.dirname, "../..") },
  // On every page. Only Kuriko itself may frame its pages: a tool's frame starts on /open here, and
  // nothing else should be able to put the consent screen or a tool's publish button under a click.
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
};

const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Browsers ignore this over plain http, so the local stack is unaffected.
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
];

export default nextConfig;
