// When kuriko-web looks whether today's usage report is due: shortly after it starts, then every 15
// minutes while it runs. The database lets one instance send it, once a day. On Cloud Run an
// instance only gets CPU while it's serving, so an install nobody touches for a day sends nothing
// that day, which is fine.
import { connect, type Sql } from "@kuriko/db/client";
import { env } from "./env.ts";
import { sendUsageReport } from "./usage-report.ts";

const FIRST_MS = 20_000;
const EVERY_MS = 15 * 60_000;

export function startUsageReports() {
  const settings = env.usageReport;
  if (!settings || !env.version) return;
  let sql: Sql | undefined;
  const check = () => void sendUsageReport((sql ??= connect(env.databaseUrl, { max: 1 })), settings, env.version);
  setTimeout(check, FIRST_MS).unref();
  setInterval(check, EVERY_MS).unref();
}
