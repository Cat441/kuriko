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

export function connect(url: string, opts: { max?: number } = {}) {
  return open(url, { max: opts.max ?? 10 });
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

function parse(url: string, opts: postgres.Options<{}>) {
  const base = { onnotice: () => {}, ...opts };
  const m = /^(postgres(?:ql)?:\/\/[^/?#]*@)(\/[^?#]*)\?([^#]*)$/.exec(url);
  const params = new URLSearchParams(m?.[3] ?? "");
  const host = params.get("host");
  if (!m || !host?.startsWith("/")) return postgres(url, base);
  params.delete("host");
  const query = params.size ? `?${params}` : "";
  return postgres(`${m[1]}localhost${m[2]}${query}`, { ...base, host });
}
