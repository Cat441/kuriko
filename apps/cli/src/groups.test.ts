import { test } from "node:test";
import assert from "node:assert/strict";
import { SNAPSHOT_LIMIT, renderGroups } from "./groups.ts";
import { readPolicyFile, renderPolicyFile } from "./policy.ts";

const a = { project: "acme-1", domain: "acme.com", adminsGroup: "platform@acme.com", buildersGroup: "builders@acme.com", clients: ["claude-code"] };
const g = (email: string, name = "") => ({ email, name, description: "" });

test("a new policy.yaml lists the company's other groups as comments, granting nothing", () => {
  const list = renderGroups([g("platform@acme.com", "Platform"), g("builders@acme.com"), g("sales@acme.com", "Sales team"), g("finance@acme.com", "finance")], a);
  assert.match(list, /^#   sales@acme\.com\s+Sales team$/m);
  assert.match(list, /^#   finance@acme\.com$/m, "a name that's just the email's start isn't repeated");
  assert.doesNotMatch(list, /platform@acme\.com|builders@acme\.com/, "Kuriko's own groups are already in roles");
  const file = renderPolicyFile(a, list);
  assert.deepEqual(readPolicyFile(file, "acme-1").roles.map((r) => r.group), ["builders@acme.com", "platform@acme.com"]);
  assert.ok(file.indexOf("sales@acme.com") < file.indexOf("connectors:"), "listed before the sections that use them");
});

test("a big company's list is capped, and says how many more kuriko groups shows", () => {
  const many = Array.from({ length: SNAPSHOT_LIMIT + 12 }, (_, i) => g(`team-${String(i).padStart(3, "0")}@acme.com`));
  const list = renderGroups(many, a);
  assert.equal(list.split("\n").filter((l) => l.startsWith("#   team-")).length, SNAPSHOT_LIMIT);
  assert.match(list, /… and 12 more/);
  assert.match(list, /kuriko groups lists them now/);
});

