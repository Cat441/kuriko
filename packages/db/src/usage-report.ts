// The usage report's side of the database (docs/telemetry.md): the counts it's made of, and the
// record of each report as sent. Only numbers come out of here: no names, emails or tool contents.
import type { Sql } from "postgres";

export interface UsageCounts {
  /** People who deployed a tool (a new one or a change) in the last 30 days. */
  builders30d: number;
  /** Tools with a published version now. */
  publishedTools: number;
  /** People who opened a published tool in the last 30 days (UTC days, today included). */
  openers30d: number;
}

/** How long after the setting arrives (a new install, or the upgrade that brings it) before the first report. */
export const FIRST_REPORT_AFTER_MS = 24 * 60 * 60 * 1000;

export interface UsageReportState {
  /** policy.yaml's usage_report; on unless turned off. */
  on: boolean;
  /** Nothing is sent before this: a day for admins to turn it off first. */
  startsAt: Date;
}

export async function usageReportState(sql: Sql): Promise<UsageReportState> {
  const [r] = await sql<{ setting: string | null; since: Date }[]>`
    select (select value from policy_settings where name = 'usage_report') as setting,
           (select applied_at from schema_migrations where version = '0025_usage_report_setting.sql') as since`;
  return { on: r!.setting !== "off", startsAt: new Date(r!.since.getTime() + FIRST_REPORT_AFTER_MS) };
}

/** The counts as of `now`. */
export async function usageCounts(sql: Sql, now = new Date()): Promise<UsageCounts> {
  const at = now.toISOString();
  const [r] = await sql<UsageCounts[]>`
    select
      (select count(distinct lower(created_by))::int from deployments
        where created_at > ${at}::timestamptz - interval '30 days' and created_at <= ${at}::timestamptz) as "builders30d",
      (select count(*)::int from tools where live_revision is not null) as "publishedTools",
      (select count(distinct lower(email))::int from tool_activity
        where opens > 0 and day > (${at}::timestamptz at time zone 'utc')::date - 30 and day <= (${at}::timestamptz at time zone 'utc')::date) as "openers30d"`;
  return r!;
}

/**
 * Claims today's report for sending, across every kuriko-web instance: the body to send, or null if
 * today's has been sent, or another try was made within the last hour. The first claim of a day
 * stores `body`; a retry gets that same body back.
 */
export async function claimUsageReport(sql: Sql, day: string, body: string): Promise<string | null> {
  const [r] = await sql<{ body: string }[]>`
    insert into usage_reports (day, body) values (${day}, ${body})
    on conflict (day) do update set attempted_at = now()
      where usage_reports.sent_at is null and usage_reports.attempted_at < now() - interval '1 hour'
    returning body`;
  return r?.body ?? null;
}

export async function finishUsageReport(sql: Sql, day: string, error: string | null) {
  await sql`update usage_reports set sent_at = case when ${error}::text is null then now() end, error = ${error} where day = ${day}`;
}

export interface UsageReportRow {
  day: string;
  body: string;
  attemptedAt: Date;
  sentAt: Date | null;
  error: string | null;
}

/** The newest reports, for the admin page. */
export async function listUsageReports(sql: Sql, limit = 90): Promise<UsageReportRow[]> {
  return [...(await sql<UsageReportRow[]>`
    select to_char(day, 'YYYY-MM-DD') as day, body, attempted_at as "attemptedAt", sent_at as "sentAt", error
    from usage_reports order by usage_reports.day desc limit ${limit}`)];
}
