// Reads for Kuriko's admin pages, and the one-time checks that guard them. Read-only on purpose:
// access changes only through policy.yaml, so nothing here changes policy, connectors or grants.
import { randomBytes } from "node:crypto";
import type { Sql } from "postgres";
import type { Access } from "@kuriko/access";

// ---------------------------------------------------------------- one-time checks

/** How long the round trip through the IdP may take. */
const CHECK_TTL = "2 minutes";
/** Slack between the web app's clock (session times) and the database's (check times). */
const CLOCK_SKEW = "5 seconds";

/** Starts a check for one admin page load; the id goes through the IdP and back. */
export async function startAdminCheck(sql: Sql, c: { userId: string; path: string; fromSession: string }): Promise<string> {
  const id = randomBytes(24).toString("base64url");
  await sql`delete from admin_checks where created_at < now() - interval '1 day'`;
  await sql`insert into admin_checks (id, user_id, path, from_session) values (${id}, ${c.userId}, ${c.path}, ${c.fromSession})`;
  return id;
}

/**
 * Uses up a check, true if it was good: unused, for this person and page, recent, and finished by a
 * new sign-in (a session that isn't the one that started it, created after it did). The session
 * that started it is then revoked, so page loads don't pile sessions up.
 */
export async function consumeAdminCheck(sql: Sql, c: { id: string; userId: string; path: string; sessionId: string }): Promise<boolean> {
  return sql.begin(async (tx) => {
    const [used] = await tx<{ fromSession: string }[]>`
      update admin_checks a set used_at = now()
      where a.id = ${c.id} and a.user_id = ${c.userId} and a.path = ${c.path} and a.used_at is null
        and a.created_at > now() - ${CHECK_TTL}::interval
        and a.from_session <> ${c.sessionId}
        and exists (select 1 from session s where s.id = ${c.sessionId} and s."userId" = ${c.userId}
                    and s."createdAt" >= a.created_at - ${CLOCK_SKEW}::interval)
      returning a.from_session as "fromSession"`;
    if (!used) return false;
    await tx`delete from session where id = ${used.fromSession} and "userId" = ${c.userId}`;
    return true;
  });
}

// ---------------------------------------------------------------- what the pages show

export interface AdminPerson {
  email: string;
  name: string;
  idpGroups: string[];
  /** Their groups are updated at every sign-in, so this is when they last signed in. */
  lastSignIn: Date;
}

/** Everyone who has signed in at least once. Nobody else is known to Kuriko. */
export async function adminPeople(sql: Sql): Promise<AdminPerson[]> {
  const rows = await sql<{ email: string; name: string; idpGroups: unknown; lastSignIn: Date }[]>`
    select email, name, "idpGroups", "updatedAt" as "lastSignIn" from "user" order by "updatedAt" desc limit 5000`;
  return rows.map((r) => {
    const g = typeof r.idpGroups === "string" ? JSON.parse(r.idpGroups) : r.idpGroups;
    return { email: r.email, name: r.name, lastSignIn: r.lastSignIn, idpGroups: Array.isArray(g) ? g.filter((x): x is string => typeof x === "string") : [] };
  });
}

export interface DayOfDecisions {
  day: string;
  allowed: number;
  masked: number;
  denied: number;
}

/** Data the gateway served or refused (from tools and from query_data), per day, oldest first. */
export async function dataDecisionsByDay(sql: Sql, days = 14): Promise<DayOfDecisions[]> {
  const rows = await sql<DayOfDecisions[]>`
    with d as (select generate_series(current_date - ${days - 1}::int, current_date, interval '1 day')::date as day)
    select to_char(d.day, 'YYYY-MM-DD') as day,
      count(e.id) filter (where e.result = 'allowed')::int as allowed,
      count(e.id) filter (where e.result = 'masked')::int as masked,
      count(e.id) filter (where e.result = 'denied')::int as denied
    from d left join audit_events e
      on e.at >= d.day and e.at < d.day + 1 and (e.action like 'data\_%' or e.action = 'query_data')
    group by d.day order by d.day`;
  return [...rows];
}

export interface AdminCounts {
  people: number;
  signedIn30d: number;
  tools: number;
  live: number;
  shared: number;
  deploys30d: number;
}

export async function adminCounts(sql: Sql): Promise<AdminCounts> {
  const [r] = await sql<AdminCounts[]>`
    select
      (select count(*) from "user")::int as people,
      (select count(*) from "user" where "updatedAt" > now() - interval '30 days')::int as "signedIn30d",
      (select count(*) from tools where status = 'active')::int as tools,
      (select count(*) from tools where status = 'active' and live_url is not null)::int as live,
      (select count(*) from tools where status = 'active' and visibility = 'org')::int as shared,
      (select count(*) from deployments where created_at > now() - interval '30 days')::int as "deploys30d"`;
  return r!;
}

/** Per data source: how many tools declare it, and how many people connected their own account. */
export async function connectorUsage(sql: Sql): Promise<Record<string, { tools: number; connected: number }>> {
  const rows = await sql<{ id: string; tools: number; connected: number }[]>`
    select c.id,
      (select count(distinct tool_id) from tool_needs n where n.connector_id = c.id)::int as tools,
      (select count(*) from user_connections u where u.connector_id = c.id)::int as connected
    from connectors c`;
  return Object.fromEntries(rows.map((r) => [r.id, { tools: r.tools, connected: r.connected }]));
}

export interface AccessRequest {
  id: string;
  requester: string;
  connector: string;
  resource: string;
  access: Access;
  reason: string;
  status: "pending" | "approved" | "denied";
  createdAt: Date;
}

export async function listAccessRequests(sql: Sql, limit = 200): Promise<AccessRequest[]> {
  return [...(await sql<AccessRequest[]>`
    select id::text, requester, connector_id as connector, resource, access, reason, status, created_at as "createdAt"
    from access_requests order by (status = 'pending') desc, created_at desc limit ${limit}`)];
}

export interface PolicyApply {
  at: Date;
  appliedBy: string;
  changes: number;
}

export async function recentPolicyApplies(sql: Sql, limit = 5): Promise<PolicyApply[]> {
  return [...(await sql<PolicyApply[]>`
    select at, applied_by as "appliedBy", jsonb_array_length(changes)::int as changes from policy_applies order by id desc limit ${limit}`)];
}

/**
 * Whether this person loaded an admin page through a fresh IdP check in the last few minutes. Used
 * by admin actions (approving a review) so an action is as fresh as the page it was made from.
 */
export async function checkedRecently(sql: Sql, c: { userId: string; path: string; minutes?: number }): Promise<boolean> {
  const [r] = await sql`
    select 1 from admin_checks where user_id = ${c.userId} and path = ${c.path} and used_at is not null
      and used_at > now() - make_interval(mins => ${c.minutes ?? 10}) limit 1`;
  return !!r;
}
