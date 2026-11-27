import { test } from "node:test";
import assert from "node:assert/strict";
import { dataAccess } from "./data-access.ts";
import type { AccessGroup, Principal } from "./types.ts";

const as = (groups: AccessGroup[]): Principal => ({ email: "rep@co.com", name: "Rep", role: "Viewer", groups, idpGroups: [] });
const group = (name: string, grants: AccessGroup["grants"]): AccessGroup => ({ id: name, name, idpGroups: [name], grants });

test("one entry per source, across groups, with where it comes from", () => {
  const s = dataAccess(
    as([
      group("data:sales:read", [{ connector: "crm", resources: ["deals"], access: "read" }]),
      group("data:sales:write", [{ connector: "crm", resources: ["deals", "notes"], access: "write" }]),
      group("data:finance:read", [{ connector: "warehouse", resources: ["revenue"], access: "read" }]),
    ]),
  );
  assert.deepEqual(s.map((x) => x.connector), ["crm", "warehouse"]);
  assert.deepEqual(s[0]!.via, ["data:sales:read", "data:sales:write"]);
  assert.equal(s[0]!.access, "write");
  assert.deepEqual(s[0]!.resources.map((r) => [r.resource, r.access]), [["deals", "write"], ["notes", "write"]]);
  assert.equal(s[1]!.access, "read");
});

test("a field is hidden only where every group hides it", () => {
  const [s] = dataAccess(
    as([
      group("a", [{ connector: "wh", resources: ["sales"], access: "read", mask: ["email", "phone"] }]),
      group("b", [{ connector: "wh", resources: ["sales"], access: "read", mask: ["phone"] }]),
    ]),
  );
  assert.deepEqual(s!.resources[0]!.hidden, ["phone"]);
  assert.deepEqual(s!.resources[0]!.partlyHidden, [], "b shows email on every row");
});

test("a field shown only through a group that limits rows is partly hidden", () => {
  const [s] = dataAccess(
    as([
      group("all", [{ connector: "wh", resources: ["sales"], access: "read", mask: ["email"] }]),
      group("mine", [{ connector: "wh", resources: ["sales"], access: "read", rows: { rep_email: "$me" } }]),
    ]),
  );
  assert.equal(s!.resources[0]!.rows, null);
  assert.deepEqual(s!.resources[0]!.hidden, []);
  assert.deepEqual(s!.resources[0]!.partlyHidden, ["email"]);
});

test("rows: every row if any group grants every row, else each group's rule in words", () => {
  const limited = dataAccess(
    as([
      group("a", [{ connector: "crm", resources: ["deals"], access: "read", rows: { rep_email: "$me" } }]),
      group("b", [{ connector: "crm", resources: ["deals"], access: "read", rows: { region: ["emea", "apac"] } }]),
    ]),
  );
  assert.deepEqual(limited[0]!.resources[0]!.rows, ["rep_email is you", "region is emea or apac"]);
  const all = dataAccess(
    as([
      group("a", [{ connector: "crm", resources: ["deals"], access: "read", rows: { rep_email: "$me" } }]),
      group("b", [{ connector: "crm", resources: ["deals"], access: "read" }]),
    ]),
  );
  assert.equal(all[0]!.resources[0]!.rows, null);
});

test("every table: listed first, and covers named tables too", () => {
  const [s] = dataAccess(
    as([
      group("a", [{ connector: "db", resources: ["*"], access: "read", mask: ["ssn"] }]),
      group("b", [{ connector: "db", resources: ["orders"], access: "write" }]),
    ]),
  );
  assert.deepEqual(s!.resources.map((r) => [r.resource, r.access]), [["*", "read"], ["orders", "write"]]);
  assert.deepEqual(s!.resources[0]!.hidden, ["ssn"]);
  // orders also comes through b, which hides nothing and covers every row.
  assert.deepEqual(s!.resources[1]!.hidden, []);
  assert.deepEqual(s!.resources[1]!.partlyHidden, []);
});

test("no groups, no sources", () => {
  assert.deepEqual(dataAccess(as([])), []);
});

test("a source is writable if any of its tables is", () => {
  const [s] = dataAccess(
    as([
      group("a", [{ connector: "crm", resources: ["deals"], access: "read" }]),
      group("b", [{ connector: "crm", resources: ["notes"], access: "write" }]),
    ]),
  );
  assert.equal(s!.access, "write");
  assert.deepEqual(s!.resources.map((r) => [r.resource, r.access]), [["deals", "read"], ["notes", "write"]]);
});

test("tables are listed by name, after every table", () => {
  const [s] = dataAccess(as([group("a", [{ connector: "db", resources: ["orders", "*", "accounts", "deals"], access: "read" }])]));
  assert.deepEqual(s!.resources.map((r) => r.resource), ["*", "accounts", "deals", "orders"]);
});
