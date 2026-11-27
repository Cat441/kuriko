import type { Access } from "./types.ts";

/** One request from `request_access`, as an admin reviews it. */
export interface AccessRequestLike {
  connector: string;
  resource: string;
  access: Access;
}

/**
 * The policy.yaml entry that would grant a request. Access goes to groups, never to one person, so
 * the group is the admin's choice: the requester's own groups are listed as a comment to pick from.
 */
export function requestYaml(r: AccessRequestLike, requesterGroups: readonly string[]): string {
  const group = requesterGroups.length === 1 ? requesterGroups[0]! : "<group>";
  const hint = requesterGroups.length > 1 ? `  # one of theirs: ${requesterGroups.join(", ")}` : requesterGroups.length ? "" : "  # they're in no group Kuriko knows";
  return [
    "access:",
    `  - group: ${group}${hint}`,
    `    connector: ${r.connector}`,
    `    resources: [${r.resource}]`,
    `    access: ${r.access}`,
  ].join("\n");
}
