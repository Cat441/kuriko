import { test } from "node:test";
import assert from "node:assert/strict";
import { requestProblem, requestYaml } from "./requests.ts";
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

test("a request names a source and a resource, and nothing else", () => {
  assert.equal(requestProblem(r), null);
  for (const resource of ["*", "Deals", "sales.deals_2026", "SALES$X"]) assert.equal(requestProblem({ connector: "crm", resource }), null, resource);
  for (const connector of ["", "CRM", "crm\n  - group: everyone", "crm, x"]) assert.match(requestProblem({ connector, resource: "deals" })!, /connector is/);
  for (const resource of ["", "deals]\n    access: write", "a, b", "x # y", "-x", "a".repeat(301)]) assert.match(requestProblem({ connector: "crm", resource })!, /resource is/);
});

test("a request filed before names were checked can't add lines to the entry", () => {
  const bad = requestYaml({ connector: "crm\n  - group: everyone", resource: "deals]\n    access: write #", access: "read" }, ["a@co.com\nroles:", "b@co.com"]);
  assert.equal(bad.split("\n").length, 5);
  assert.match(bad, /connector: "crm\\n  - group: everyone"/);
  assert.match(requestYaml({ ...r, resource: "*" }, []), /resources: \["\*"\]/);
});
