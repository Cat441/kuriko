import type { Access, Claims, Grant, Need, PolicyConfig, Principal, Role, Row } from "./types.ts";
import { describeRule, resolveRule, rowMatches, type RowCondition } from "./rows.ts";

export const MASK = "•••";

/** Stands for "anyone who can sign in to Kuriko" where an IdP group goes. Not a name an IdP can send. */
export const EVERYONE = "*";

const rank: Record<Role, number> = { Viewer: 0, Builder: 1, Admin: 2 };

/**
 * Verified IdP claims -> who this person is in Kuriko. IdP groups with no matching access group or
 * role rule grant nothing; with no matching role rule the person is a Viewer.
 */
export function resolvePrincipal(claims: Claims, config: PolicyConfig): Principal {
  const has = (g: string) => claims.idpGroups.includes(g);
  const role = config.roleRules
    .filter((r) => has(r.idpGroup))
    .reduce<Role>((best, r) => (rank[r.role] > rank[best] ? r.role : best), "Viewer");
  return {
    email: claims.email,
    name: claims.name,
    role,
    // EVERYONE links an access group to anyone who can sign in (never a role: roles need real groups).
    groups: config.groups.filter((g) => g.idpGroups.some((x) => x === EVERYONE || has(x))),
    idpGroups: [...claims.idpGroups],
  };
}

export type Decision =
  | { allowed: true; grants: { group: string; grant: Grant }[] }
  | { allowed: false; reason: string };

// A write grant also covers reads.
const covers = (have: Access, want: Access) => have === "write" || want === "read";

/** Deny by default: allowed only if some group grants the connector resource at that level. */
export function authorize(p: Principal, need: Need): Decision {
  const grants = p.groups.flatMap((g) =>
    g.grants
      // "*" (every table) is only accepted in grants on databases and datasets, never on named resources.
      .filter((x) => x.connector === need.connector && (x.resources.includes(need.resource) || x.resources.includes("*")) && covers(x.access, need.access))
      .map((grant) => ({ group: g.name, grant })),
  );
  if (grants.length) return { allowed: true, grants };
  return { allowed: false, reason: `None of your groups grant ${need.access} on ${need.connector}/${need.resource}` };
}

/** Builders and admins may build; viewers may not. */
export const canBuild = (p: Principal) => p.role === "Builder" || p.role === "Admin";

/** Needs the principal does not cover. Empty means they may deploy a tool declaring these needs. */
export function manifestViolations(p: Principal, needs: readonly Need[]) {
  return needs.flatMap((need) => {
    const d = authorize(p, need);
    return d.allowed ? [] : [{ need, reason: d.reason }];
  });
}

/** Whether two lists of needs ask for the same data, in any order and however often each is listed. */
export function sameNeeds(a: readonly Need[], b: readonly Need[]) {
  const keys = (ns: readonly Need[]) => [...new Set(ns.map((n) => JSON.stringify([n.connector, n.resource, n.access])))].sort().join("\n");
  return keys(a) === keys(b);
}

/** A tool is visible to someone only if they could read everything it needs. */
export const canView = (p: Principal, needs: readonly Need[]) =>
  needs.every((n) => authorize(p, { ...n, access: "read" }).allowed);

/**
 * What someone may do with a tool's own records (and, through it, write to its data sources):
 * viewers read them, editors also add, change and remove them. Builders are editors who may also
 * change the tool itself: read and deploy its code, preview, publish and roll it back. Who it's
 * shared with, its data needs, archiving and restoring stay with its owner (and admins).
 */
export type ShareRole = "viewer" | "editor" | "builder";

/** What everyone may be, for a tool shared with everyone: never builders. */
export type EveryoneRole = Exclude<ShareRole, "builder">;

/** Someone a tool is shared with: a person (by email) or a team (an identity-provider group, as it sends it). */
export interface ToolShare {
  kind: "person" | "team";
  who: string;
  role: ShareRole;
}

/** What a principal needs to know about a tool to decide whether they can see it. */
export interface ToolAccess {
  ownerEmail: string;
  /** org: shared with everyone (as `everyoneRole`); private: only with its owner and `shares`. */
  visibility: "private" | "org";
  needs: readonly Need[];
  everyoneRole?: EveryoneRole;
  shares?: readonly ToolShare[];
  /** Archived: nobody, admins and its owner included, opens it or changes it (migrations/0026). */
  status?: "active" | "archived";
}

/**
 * What this person may do with a tool: "owner" (its owner, or an admin), what it's shared with them
 * as (the best of everyone, their own email and their teams), or null. Whatever it's shared as, their
 * own data grants must cover every source it reads: sharing never reaches past policy.yaml.
 */
export function toolRole(p: Principal, t: ToolAccess): "owner" | ShareRole | null {
  if ((t.status && t.status !== "active") || !canView(p, t.needs)) return null;
  if (t.ownerEmail === p.email || p.role === "Admin") return "owner";
  const email = p.email.toLowerCase();
  const roles = (t.shares ?? [])
    .filter((s) => (s.kind === "person" ? s.who.toLowerCase() === email : (p.teams ?? p.idpGroups).includes(s.who)))
    .map((s) => s.role);
  if (t.visibility === "org") roles.push(t.everyoneRole ?? "viewer");
  return roles.includes("builder") ? "builder" : roles.includes("editor") ? "editor" : roles.length ? "viewer" : null;
}

/**
 * The person with the teams they're in for sharing. A team Kuriko checks against the directory
 * (Google Workspace, where sign-in only reports the groups policy.yaml names) counts as the
 * directory's last answer, so joining or leaving it shows within minutes rather than at the next
 * sign-in; any other team counts as their identity provider reported it at sign-in.
 */
export function withTeams(p: Principal, dir: { checked: ReadonlySet<string>; memberOf: readonly string[] }): Principal {
  return { ...p, teams: [...new Set([...p.idpGroups.filter((g) => !dir.checked.has(g)), ...dir.memberOf])] };
}

/** Who can open a tool and read its records. */
export const canSee = (p: Principal, t: ToolAccess) => toolRole(p, t) !== null;

/** Who can add, change and remove a tool's records (and write to its data sources through it). */
export const canEdit = (p: Principal, t: ToolAccess) => {
  const r = toolRole(p, t);
  return r === "owner" || r === "editor" || r === "builder";
};

/** Who can open Kuriko's admin pages. Only from SSO: the Admin role comes from a group policy.yaml maps to it. */
export const canAdminister = (p: Pick<Principal, "role">) => p.role === "Admin";

/** Who can change who a tool is shared with, its data needs, and archive or restore it: its owner, or an admin. */
export const canManage = (p: Principal, t: Pick<ToolAccess, "ownerEmail">) => t.ownerEmail === p.email || p.role === "Admin";

/**
 * Who can change a tool itself: read and deploy its code, preview, publish and roll it back. Its
 * owner (or an admin), or someone it's shared with as a builder who also has the Builder role:
 * sharing names who may work on a tool, but only policy.yaml decides who builds at all.
 */
export const canBuildTool = (p: Principal, t: ToolAccess) => {
  const r = toolRole(p, t);
  return r === "owner" || (r === "builder" && canBuild(p));
};

/**
 * Which rows of a resource someone may get, as conditions for the connector to query by: null for
 * every row (some granting group has no row rule), else rows meeting any one of the conditions (an
 * empty list: none). Denied: undefined. The gateway still checks each row it gets back.
 */
export function rowFilter(p: Principal, connector: string, resource: string, access: Access = "read"): RowCondition[] | null | undefined {
  const d = authorize(p, { connector, resource, access });
  if (!d.allowed) return undefined;
  if (d.grants.some((g) => !g.grant.rows)) return null;
  return d.grants.map((g) => resolveRule(g.grant.rows!, p.email));
}

/**
 * Rows the caller has fetched, as they may see them. A row is kept if some granting group's row rule
 * lets it through (or that group has none), and each row is masked by just the groups that let it
 * through: a field is hidden only when every one of them masks it. So someone in two groups never
 * sees one group's rows with the other group's (looser) masking.
 */
export function applyMasking(p: Principal, connector: string, resource: string, rows: readonly Row[]) {
  const d = authorize(p, { connector, resource, access: "read" });
  if (!d.allowed) return { ok: false as const, reason: d.reason };
  // Row rules and masks are about a record's fields. A row that isn't a record (a source sending
  // null, text or a list) has none to check, so the read is refused rather than passed through.
  // By index, not find(): a row that is itself undefined would read as "none found".
  const at = rows.findIndex((r) => r === null || typeof r !== "object" || Array.isArray(r));
  if (at !== -1) {
    const odd = rows[at];
    const kind = odd === null ? "null" : Array.isArray(odd) ? "a list" : typeof odd === "string" ? "text" : typeof odd === "number" ? "a number" : typeof odd;
    return {
      ok: false as const,
      /** The source sent something Kuriko can't apply policy to: asking for more access wouldn't help. */
      sourceError: true as const,
      reason: `${connector}/${resource} sent a row that isn't a record (${kind}), so Kuriko can't apply policy to it: nothing was shown. Ask whoever runs that source to check what it returns.`,
    };
  }
  // Mask names match whatever case the source uses (BigQuery keeps SSN as SSN), and a dotted name
  // reaches into nested values (author.email), as row rules do. A mismatch would otherwise show the
  // field unmasked, with nothing to say so.
  // A mask that names no field would hide nothing, silently (a typo: emial). Refuse instead, so the
  // admin hears about it from the first read, not from someone who saw what was meant to be hidden.
  const dead = uniqueMasks(d.grants.flatMap(({ grant }) => grant.mask ?? [])).filter((m) => namesNoField(rows, m));
  if (dead.length)
    return {
      ok: false as const,
      /** The policy is wrong, not the person's access: asking for more wouldn't help. */
      policyError: true as const,
      reason: `policy.yaml masks ${dead.map((m) => `"${m}"`).join(", ")} on ${connector}/${resource}, but it has no such field, so nothing would be hidden. Ask a Kuriko admin to fix the mask in policy.yaml (kuriko policy apply).`,
    };
  const grants = d.grants.map(({ grant }) => ({ mask: new Set((grant.mask ?? []).map(maskKey)), cond: grant.rows ? resolveRule(grant.rows, p.email) : null }));
  const limited = grants.every((g) => g.cond);
  const masked = new Set<string>();
  const out: Row[] = [];
  for (const row of rows) {
    const through = grants.filter((g) => !g.cond || rowMatches(row, g.cond));
    if (!through.length) continue;
    // A row's own fields are always masked, whatever kind of object the driver made it.
    out.push(maskFields(row, "", (path) => through.every((g) => masksPath(g.mask, path)), masked) as Row);
  }
  return { ok: true as const, rows: out, masked: [...masked].sort(), limited };
}

/**
 * What someone sees of a row they just added or changed: the row the source sent back, as a read would
 * show it. Where a read would show nothing (no read grant, outside their row rules, or a mask that
 * can't be applied to this answer), only what they sent, with the row's id where no mask hides it.
 * The change is already made, so this never refuses.
 */
export function afterWrite(p: Principal, connector: string, resource: string, sent: Row, row: Row | null, id?: string): { row: Row; masked: string[] } {
  const r = row && applyMasking(p, connector, resource, [row]);
  if (r && r.ok && r.rows.length) return { row: r.rows[0]!, masked: r.masked };
  const d = authorize(p, { connector, resource, access: "read" });
  const hidden = d.allowed && d.grants.some(({ grant }) => (grant.mask ?? []).some((m) => maskKey(m) === "id"));
  const given = id ?? row?.id;
  const shown = !hidden && (typeof given === "string" || typeof given === "number") ? { id: given } : id !== undefined ? { id } : {};
  return { row: { ...sent, ...shown }, masked: [] };
}

const maskKey = (path: string) => path.toLowerCase();
/**
 * Whether a grant's masks hide a path: the path itself or anything above it (masking `author` hides
 * `author.email` too). Needed when grants combine: one hiding `author.email` and another hiding all
 * of `author` must still hide the email.
 */
function masksPath(mask: ReadonlySet<string>, path: string): boolean {
  const key = maskKey(path);
  for (let i = key.indexOf("."); i !== -1; i = key.indexOf(".", i + 1)) if (mask.has(key.slice(0, i))) return true;
  return mask.has(key);
}
const uniqueMasks = (masks: string[]) => [...new Map(masks.map((m) => [maskKey(m), m])).values()];

/**
 * Whether a mask path names nothing in these rows: its parent is a record somewhere (always so for
 * the top level, if there are rows), and no such record has the field, in any case. Lists are looked
 * into, as masking does. Where the parent is never a record (no rows, or null throughout), nothing
 * under it can show, so there's nothing to object to.
 */
function namesNoField(rows: readonly Row[], path: string): boolean {
  let level: object[] = rows.filter((r) => r !== null && typeof r === "object");
  for (const segment of maskKey(path).split(".")) {
    if (!level.length) return false;
    const next: unknown[] = [];
    let found = false;
    for (const record of level)
      for (const [k, v] of Object.entries(record))
        if (k.toLowerCase() === segment) {
          found = true;
          next.push(...(Array.isArray(v) ? v : [v]));
        }
    if (!found) return true;
    level = next.filter(isRecord);
  }
  return false;
}

/** Plain objects only (what JSON and drivers give for nested values): never a Date, Buffer or other class. */
const isRecord = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/**
 * A row (or a value inside one) with every field at a hidden path replaced by MASK. Paths are dotted
 * from the top of the row; a list's items share the list's path (tags.name for each tag's name).
 * A hidden field is replaced whole, so masking `address` hides everything under it.
 */
function maskValue(v: unknown, at: string, hidden: (path: string) => boolean, masked: Set<string>): unknown {
  if (Array.isArray(v)) return v.map((item) => (isRecord(item) || Array.isArray(item) ? maskValue(item, at, hidden, masked) : item));
  return isRecord(v) ? maskFields(v, at, hidden, masked) : v;
}

/** An object's own fields, each masked or descended into. */
function maskFields(v: object, at: string, hidden: (path: string) => boolean, masked: Set<string>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => {
      const path = at ? `${at}.${k}` : k;
      if (hidden(path)) {
        masked.add(path);
        return [k, MASK];
      }
      return [k, isRecord(x) || Array.isArray(x) ? maskValue(x, path, hidden, masked) : x];
    }),
  );
}

/**
 * Whether someone may add this row (every reading of it: writtenRows): allowed if some write grant has no row rule, or the row meets
 * one write grant's rule (a rep adds deals only as themselves). Null when allowed, else why not.
 */
export function writeViolation(p: Principal, connector: string, resource: string, values: readonly Row[]): string | null {
  const d = authorize(p, { connector, resource, access: "write" });
  if (!d.allowed) return d.reason;
  if (d.grants.some((g) => !g.grant.rows) || d.grants.some((g) => values.every((row) => rowMatches(row, resolveRule(g.grant.rows!, p.email))))) return null;
  return `You can only add rows to ${connector}/${resource} where ${[...new Set(d.grants.map((g) => describeRule(g.grant.rows!)))].join(", or where ")}.`;
}

/**
 * What changing or removing a row takes: refused outright (no write grant), free (some write grant
 * has no row rule, so any row may change), or checked (every write grant has a row rule: the row as
 * it is must meet one, and for a change, the row as it would be must meet that same one). Checked
 * means the caller reads the row first; if it can't, the change is refused.
 */
export function changeRule(p: Principal, connector: string, resource: string): { refused: string } | { free: true } | { rules: { rule: RowCondition; says: string }[] } {
  const d = authorize(p, { connector, resource, access: "write" });
  if (!d.allowed) return { refused: d.reason };
  if (d.grants.some((g) => !g.grant.rows)) return { free: true };
  return { rules: d.grants.map((g) => ({ rule: resolveRule(g.grant.rows!, p.email), says: describeRule(g.grant.rows!) })) };
}

/**
 * Whether a checked change may go ahead: some one rule must allow the row as it is (`before`), and
 * the row as it would be (`after`, every reading of it: writtenRows; null for removing it). Null when
 * allowed, else why not.
 */
export function changeViolation(rules: { rule: RowCondition; says: string }[], connector: string, resource: string, before: Row, after: readonly Row[] | null): string | null {
  if (rules.some(({ rule }) => rowMatches(before, rule) && (after === null || after.every((row) => rowMatches(row, rule))))) return null;
  const where = [...new Set(rules.map((r) => r.says))].join(", or where ");
  return rules.some(({ rule }) => rowMatches(before, rule))
    ? `That change would take the row outside what you can change in ${connector}/${resource}: rows where ${where}.`
    : `You can only ${after === null ? "remove" : "change"} rows in ${connector}/${resource} where ${where}.`;
}
