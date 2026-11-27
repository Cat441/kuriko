// The daily usage report to Kuriko: everything it sends is built and sent here (docs/telemetry.md).
// Counts only, from kuriko-web, which can't read data source credentials; the gateway never makes
// this call. policy.yaml's usage_report: off stops it, and nothing is sent in the first day. Nothing in Kuriko depends on it: a refused, unreachable or revoked report is noted for
// the admin page and changes nothing else.
import { claimUsageReport, finishUsageReport, usageCounts, usageReportState, type Sql, type UsageCounts } from "@kuriko/db/client";

/** The report, whole. A new field means a new `format`, docs/telemetry.md, and the registry's parser. */
export interface UsageReport extends UsageCounts {
  format: 1;
  /** The UTC day it was made. */
  day: string;
  /** The Kuriko version the install runs. */
  version: string;
}

export interface ReportSettings {
  url: string;
  /** Derived from the install's access key by the CLI. It can send reports and nothing else. */
  id: string;
}

const TIMEOUT_MS = 10_000;

export async function buildUsageReport(sql: Sql, version: string, now = new Date()): Promise<UsageReport> {
  const { builders30d, publishedTools, openers30d } = await usageCounts(sql, now);
  // Named one by one, so nothing added to the counts is ever sent without being added here.
  return { format: 1, day: now.toISOString().slice(0, 10), version, builders30d, publishedTools, openers30d };
}

/**
 * "off": this install can't send one, or its admins turned it off. "waiting": still in the first day.
 */
export type SendResult = "off" | "waiting" | "not-due" | "sent" | "failed";

/** Sends today's report if it's due. Never throws. */
export async function sendUsageReport(
  sql: Sql,
  settings: ReportSettings | null,
  version: string | null,
  o: { now?: Date; fetch?: typeof fetch; log?: (msg: string) => void } = {},
): Promise<SendResult> {
  if (!settings || !version) return "off";
  const log = o.log ?? console.log;
  try {
    // Read every time, so turning it off in policy.yaml takes effect at once.
    const state = await usageReportState(sql);
    if (!state.on) return "off";
    if ((o.now ?? new Date()) < state.startsAt) return "waiting";
    const report = await buildUsageReport(sql, version, o.now);
    const body = await claimUsageReport(sql, report.day, JSON.stringify(report));
    if (body === null) return "not-due";
    let error: string | null = null;
    try {
      const res = await (o.fetch ?? fetch)(settings.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${settings.id}` },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await res.body?.cancel();
      if (!res.ok) error = `Kuriko answered ${res.status}`;
    } catch (e) {
      error = `Couldn't reach Kuriko: ${(e as Error).message}`.slice(0, 300);
    }
    await finishUsageReport(sql, report.day, error);
    if (error) log(`[usage-report] not sent: ${error}`);
    return error ? "failed" : "sent";
  } catch (e) {
    log(`[usage-report] not sent: ${(e as Error).message}`);
    return "failed";
  }
}
