import type { Access } from "./types.ts";

/** One request from `request_access`, as an admin reviews it. */
export interface AccessRequestLike {
  connector: string;
  resource: string;
  access: Access;
}

const CONNECTOR = /^[a-z][a-z0-9-]{1,30}$/;
/** A resource as a source names it (a table, or a name from policy.yaml), or "*" for all of them. */
const RESOURCE = /^(\*|[A-Za-z0-9_][A-Za-z0-9_$.-]{0,299})$/;

/** Why a request can't be filed (it names no source or resource Kuriko could have), or null. */
export function requestProblem(r: Pick<AccessRequestLike, "connector" | "resource">): string | null {
  if (!CONNECTOR.test(r.connector)) return "connector is a data source's id, as list_connectors shows it (lowercase letters, digits and dashes).";
  if (!RESOURCE.test(r.resource)) return "resource is one resource's name, as list_connectors shows it, or *.";
  return null;
}

/** A value as it can stand in YAML: as it is when that's plainly safe, else quoted (JSON is YAML). */
const yaml = (v: string) => (/^[A-Za-z_][A-Za-z0-9_@.$-]*$/.test(v) && !/^(true|false|null|yes|no|on|off|y|n)$/i.test(v) ? v : JSON.stringify(v));

/**
 * The policy.yaml entry that would grant a request. Access goes to groups, never to one person, so
 * the group is the admin's choice: the requester's own groups are listed as a comment to pick from.
 */
export function requestYaml(r: AccessRequestLike, requesterGroups: readonly string[]): string {
  const group = requesterGroups.length === 1 ? yaml(requesterGroups[0]!) : "<group>";
  const hint = requesterGroups.length > 1 ? `  # one of theirs: ${requesterGroups.map(yaml).join(", ")}` : requesterGroups.length ? "" : "  # they're in no group Kuriko knows";
  return [
    "access:",
    `  - group: ${group}${hint}`,
    `    connector: ${yaml(r.connector)}`,
    `    resources: [${yaml(r.resource)}]`,
    `    access: ${r.access}`,
  ].join("\n");
}
