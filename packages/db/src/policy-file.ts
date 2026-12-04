// Reading an install's live policy in the policy file's shape, and making it match a policy file.
// Run by `kuriko policy plan|apply`, inside the cloud (the migrate job), never from an admin's machine.
import { createHash } from "node:crypto";
import { DEFAULT_MAX_RECORDS_PER_DAY, describeChange, diffPolicy, groupName, isRecordsPerDay, normalize, type Analytics, type PolicyChange, type PolicyState, type RecordsPerDay } from "@kuriko/access";
import type { Sql } from "postgres";

export const policyHash = (s: PolicyState) => createHash("sha256").update(JSON.stringify(normalize(s))).digest("hex");

/** The live policy. Access groups conferred by several IdP groups count as one grant per IdP group. */
export async function readPolicyState(sql: Sql): Promise<PolicyState> {
  const [roles, connectors, grants, clients, settings] = await Promise.all([
    sql<PolicyState["roles"]>`select idp_group as "group", role from role_rules`,
    sql<PolicyState["connectors"]>`select id, name, kind, credential_mode as mode, secret_ref as "secretRef", config from connectors`,
    sql<PolicyState["grants"]>`
      select l.idp_group as "group", g.connector_id as connector, g.resources, g.access, g.mask, g.rows
      from grants g join idp_group_links l on l.access_group_id = g.access_group_id`,
    sql<{ client: string }[]>`select client from mcp_clients`,
    sql<{ name: string; value: string }[]>`select name, value from policy_settings`,
  ]);
  const setting = (name: string) => settings.find((s) => s.name === name)?.value;
  return normalize({
    roles: [...roles],
    connectors: [...connectors],
    grants: grants.map(({ rows, ...g }) => ({ ...g, ...(rows ? { rows } : {}) })),
    clients: clients.map((c) => c.client),
    // No row: the default, as installs had before the setting existed.
    reviews: setting("reviews") === "off" ? "off" : "org-wide",
    analytics: analyticsValue(setting("analytics")),
    usageReport: setting("usage_report") === "off" ? "off" : "on",
    maxRecordsPerDay: recordsPerDayValue(setting("max_records_per_day")),
  });
}

/** The last apply, if this install's policy comes from a file. */
export async function lastPolicyApply(sql: Sql): Promise<{ at: Date; appliedBy: string; sha256: string } | null> {
  const [row] = await sql<{ at: Date; appliedBy: string; sha256: string }[]>`
    select at, applied_by as "appliedBy", sha256 from policy_applies order by id desc limit 1`;
  return row ?? null;
}

export class PolicyApplyError extends Error {
  override name = "PolicyApplyError";
}

/**
 * Makes the live policy exactly `want`, in one transaction, and records the apply and each change in
 * the audit log. With `expect` (the hash a plan was made against), refuses if the policy has changed
 * since. Returns what changed.
 */
export async function applyPolicy(sql: Sql, want: PolicyState, opts: { by: string; expect?: string }): Promise<PolicyChange[]> {
  want = normalize(want);
  return sql.begin(async (tx) => {
    // One apply at a time, and nothing else changing policy meanwhile.
    await tx`lock table role_rules, access_groups, idp_group_links, grants, connectors, mcp_clients, policy_settings in exclusive mode`;
    const have = await readPolicyState(tx as unknown as Sql);
    if (opts.expect && policyHash(have) !== opts.expect)
      throw new PolicyApplyError("The install's access changed after the plan was made. Run the plan again to see the current changes.");
    const changes = diffPolicy(have, want);

    const removed = changes.filter((c) => c.kind === "connector" && c.op === "remove").map((c) => (c as { id: string }).id);
    if (removed.length) {
      const used = await tx<{ tool: string; connector: string }[]>`
        select distinct tool_id as tool, connector_id as connector from tool_needs where connector_id = any(${removed}) order by 1`;
      if (used.length)
        throw new PolicyApplyError(
          `Can't remove ${[...new Set(used.map((u) => u.connector))].join(", ")}: tools use it (${used.map((u) => `${u.tool} → ${u.connector}`).join(", ")}). Keep it in the file, or remove those tools first.`,
        );
    }

    // Grants and roles are rewritten whole; connectors are updated in place (tools refer to them).
    await tx`delete from access_groups`; // and, through cascades, their IdP links and grants
    await tx`delete from role_rules`;
    for (const r of want.roles) await tx`insert into role_rules (idp_group, role) values (${r.group}, ${r.role})`;
    for (const c of want.connectors)
      await tx`
        insert into connectors (id, name, kind, credential_mode, secret_ref, config)
        values (${c.id}, ${c.name}, ${c.kind}, ${c.mode}, ${c.secretRef}, ${tx.json(c.config as never)})
        on conflict (id) do update set name = excluded.name, kind = excluded.kind, credential_mode = excluded.credential_mode,
          secret_ref = excluded.secret_ref, config = excluded.config`;
    if (removed.length) await tx`delete from connectors where id = any(${removed})`;
    const groupIds = new Map<string, string>();
    for (const g of want.grants) {
      let id = groupIds.get(g.group);
      if (!id) {
        id = groupId(g.group);
        for (let n = 2; [...groupIds.values()].includes(id); n++) id = `${groupId(g.group)}-${n}`;
        groupIds.set(g.group, id);
        await tx`insert into access_groups (id, name) values (${id}, ${groupName(g.group)})`;
        await tx`insert into idp_group_links (access_group_id, idp_group, display_name) values (${id}, ${g.group}, ${groupName(g.group)})`;
      }
      await tx`insert into grants (access_group_id, connector_id, resources, access, mask, rows)
               values (${id}, ${g.connector}, ${g.resources}, ${g.access}, ${g.mask}, ${g.rows ? tx.json(g.rows as never) : null})`;
    }

    await tx`delete from mcp_clients`;
    for (const c of want.clients) await tx`insert into mcp_clients (client) values (${c})`;
    await tx`insert into policy_settings (name, value) values ('reviews', ${want.reviews}) on conflict (name) do update set value = excluded.value`;
    await tx`insert into policy_settings (name, value) values ('analytics', ${want.analytics}) on conflict (name) do update set value = excluded.value`;

    await tx`insert into policy_settings (name, value) values ('usage_report', ${want.usageReport}) on conflict (name) do update set value = excluded.value`;

    await tx`insert into policy_settings (name, value) values ('max_records_per_day', ${String(want.maxRecordsPerDay)}) on conflict (name) do update set value = excluded.value`;

    await tx`insert into policy_applies (applied_by, sha256, policy, changes)
             values (${opts.by}, ${policyHash(want)}, ${tx.json(want as never)}, ${tx.json(changes as never)})`;
    await tx`insert into audit_events (actor, action, target, result, detail)
             values (${opts.by}, 'policy_apply', 'policy.yaml', 'allowed', ${changes.length ? `${changes.length} change${changes.length === 1 ? "" : "s"}` : "no changes"})`;
    for (const c of changes)
      await tx`insert into audit_events (actor, action, target, result, detail)
               values (${opts.by}, ${`policy_${c.op}`}, ${target(c)}, 'allowed', ${describeChange(c)})`;
    return changes;
  });
}

/** One access group per IdP group, with ids stable across applies so audit history and links stay readable. */
const groupId = (g: string) => (g === "*" ? "everyone" : `idp-${g.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`);

const target = (c: PolicyChange) =>
  c.kind === "role" ? `role:${c.group}`
  : c.kind === "connector" ? `connector:${c.id}`
  : c.kind === "client" ? `client:${c.client}`
  : c.kind === "reviews" ? "setting:reviews"
  : c.kind === "analytics" ? "setting:analytics"
  : c.kind === "usage_report" ? "setting:usage_report"
  : c.kind === "max_records_per_day" ? "setting:max_records_per_day"
  : `${c.connector}:${groupName(c.group)}`;

/** Whether changes everyone would see wait for an admin (policy.yaml's reviews; on unless turned off). */
export async function reviewsRequired(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ value: string }[]>`select value from policy_settings where name = 'reviews'`;
  return row?.value !== "off";
}

const analyticsValue = (v: string | undefined): Analytics => (v === "teams" || v === "off" ? v : "people");

/** Who sees how tools are used (policy.yaml's analytics; people unless set otherwise). */
export async function analyticsSetting(sql: Sql): Promise<Analytics> {
  const [row] = await sql<{ value: string }[]>`select value from policy_settings where name = 'analytics'`;
  return analyticsValue(row?.value);
}

const recordsPerDayValue = (v: string | undefined): RecordsPerDay => {
  const n = v === "unlimited" ? v : v === undefined ? undefined : Number(v);
  return isRecordsPerDay(n) ? n : DEFAULT_MAX_RECORDS_PER_DAY;
};

/** How many records a person may add, or change, through an AI app (MCP) in 24 hours (policy.yaml's max_records_per_day). */
export async function maxRecordsPerDay(sql: Sql): Promise<RecordsPerDay> {
  const [row] = await sql<{ value: string }[]>`select value from policy_settings where name = 'max_records_per_day'`;
  return recordsPerDayValue(row?.value);
}
