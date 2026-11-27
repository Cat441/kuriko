import { test } from "node:test";
import assert from "node:assert/strict";
import { requestYaml } from "./requests.ts";
import { canAdminister } from "./policy.ts";

const r = { connector: "crm", resource: "deals", access: "read" } as const;

test("a request becomes the access entry that would grant it, for a group the admin picks", () => {
  assert.equal(requestYaml(r, ["sales@co.com"]), "access:\n  - group: sales@co.com\n    connector: crm\n    resources: [deals]\n    access: read");
  const several = requestYaml(r, ["sales@co.com", "ops@co.com"]);
  assert.match(several, /group: <group>  # one of theirs: sales@co\.com, ops@co\.com/);
  assert.match(requestYaml(r, []), /# they're in no group Kuriko knows/);
});

test("only the Admin role administers", () => {
  assert.equal(canAdminister({ role: "Admin" }), true);
  assert.equal(canAdminister({ role: "Builder" }), false);
  assert.equal(canAdminister({ role: "Viewer" }), false);
});
