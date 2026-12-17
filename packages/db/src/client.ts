// Everything except the migrator, for apps that only read and write (e.g. the web app bundle).
import postgres from "postgres";

export * from "./queries.ts";
export * from "./policy-file.ts";
export * from "./admin.ts";
export * from "./issues.ts";
export * from "./reviews.ts";
export * from "./activity.ts";
export * from "./usage-report.ts";
export type { Sql } from "postgres";

/**
 * Every Cloud Run instance of every app opens its own pools against one database, and the smallest
 * Cloud SQL tier allows 22 app connections in all. So pools stay small, and connections nobody is
 * using close after IDLE_S instead of being held forever (postgres.js's default).
 */
export const IDLE_S = 20;

export function connect(url: string, opts: { max?: number } = {}) {
  return open(url, { max: opts.max ?? 4 });
}

/**
 * postgres.js for a connection URL in the usual libpq form. That includes a Unix socket given as
 * `postgres://user:pass@/db?host=/cloudsql/project:region:instance` (how Cloud Run reaches Cloud SQL),
 * which postgres.js can't parse itself: a URL with credentials and an empty host is invalid.
 */
export function open(url: string, opts: postgres.Options<{}> = {}) {
  try {
    return parse(url, opts);
  } catch {
    // postgres.js puts the whole URL, password included, in its error. Never let that reach logs.
    throw new Error("Invalid Postgres connection URL (not shown: it contains a password)");
  }
}

/**
 * `sslmode=no-verify` (node-postgres's name, as in Kuriko's AWS install): TLS, without checking the
 * server's certificate. postgres.js has no such mode (it checks on anything but require, allow and
 * prefer, while node-postgres checks on those), so it's given here, for both to read one URL alike.
 */
function withoutVerify(url: string): { url: string; ssl?: { rejectUnauthorized: false } } {
  const at = url.indexOf("?");
  if (at < 0) return { url };
  const params = new URLSearchParams(url.slice(at + 1));
  if (params.get("sslmode") !== "no-verify") return { url };
  params.delete("sslmode");
  return { url: url.slice(0, at) + (params.size ? `?${params}` : ""), ssl: { rejectUnauthorized: false } };
}

function parse(given: string, opts: postgres.Options<{}>) {
  const { url, ssl } = withoutVerify(given);
  const base = { onnotice: () => {}, idle_timeout: IDLE_S, ...(ssl ? { ssl } : {}), ...opts };
  const m = /^(postgres(?:ql)?:\/\/[^/?#]*@)(\/[^?#]*)\?([^#]*)$/.exec(url);
  const params = new URLSearchParams(m?.[3] ?? "");
  const host = params.get("host");
  if (!m || !host?.startsWith("/")) return postgres(url, base);
  params.delete("host");
  const query = params.size ? `?${params}` : "";
  return postgres(`${m[1]}localhost${m[2]}${query}`, { ...base, host });
}
