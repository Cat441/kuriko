import { test } from "node:test";
import assert from "node:assert/strict";
import { GATEWAY_ROLE, WEB_ROLE, applyRole, roleFromUrl } from "./roles.ts";
import type { Sql } from "./client.ts";

test("the gateway's role and password come from its URL, in Cloud SQL's socket form too", () => {
  const pw = "0123456789abcdef0123456789abcdef01234567";
  assert.deepEqual(roleFromUrl(`postgres://kuriko_gateway:${pw}@/kuriko?host=/cloudsql/p:europe-west2:kuriko-db`), { name: "kuriko_gateway", password: pw });
  assert.deepEqual(roleFromUrl(`postgresql://kuriko_gateway:${pw}@localhost:5432/kuriko`).name, "kuriko_gateway");
  assert.throws(() => roleFromUrl(`postgres://kuriko_gateway@/kuriko`), /role and password/);
  assert.throws(() => roleFromUrl(`postgres://kuriko_gateway:short@/kuriko`), /at least 24/);
  assert.throws(() => roleFromUrl(`postgres://kuriko_gateway:${"x".repeat(23)}@/kuriko`), /at least 24/);
  assert.equal(roleFromUrl(`postgres://kuriko_gateway:${"x".repeat(24)}@/kuriko`).password.length, 24);
  assert.throws(() => roleFromUrl(`postgres://"evil";drop:${pw}@/kuriko`), /plain role name/);
});

test("the gateway's grants never include kuriko-web's sign-in state, nor changing the audit log", () => {
  for (const t of ["session", "account", "verification", "jwks", "user", "ssoProvider"]) assert.equal(GATEWAY_ROLE.tables[t], undefined, t);
  for (const t of Object.keys(GATEWAY_ROLE.tables)) assert.doesNotMatch(t, /^oauth/i, t);
  assert.deepEqual(GATEWAY_ROLE.tables.audit_events, ["insert"]);
  assert.deepEqual(GATEWAY_ROLE.columns.user, ["email", "name", "idpGroups"]);
});

test("kuriko-web's grants never reach connection tokens, the gateway's tables, or changing audit and policy", () => {
  assert.deepEqual(WEB_ROLE.tables.audit_events, ["select"]);
  assert.equal(WEB_ROLE.tables.user_connections, undefined);
  assert.ok(!WEB_ROLE.columns.user_connections!.includes("token"));
  for (const t of ["tool_records", "connect_states", "people"]) assert.equal(WEB_ROLE.tables[t], undefined, t);
  for (const t of ["connectors", "access_groups", "grants", "idp_group_links", "role_rules", "mcp_clients", "tools"]) assert.deepEqual(WEB_ROLE.tables[t], ["select"], t);
});

test("a table can't be both in a role's list and one it gets everything on (that would widen the list)", async () => {
  const url = `postgres://kuriko_x:${"p".repeat(24)}@/kuriko`;
  const spec = { tables: { audit_events: ["insert"] as const }, columns: { user: ["email"] } };
  const nothing = {} as Sql; // refused before it touches the database
  await assert.rejects(applyRole(nothing, url, spec, ["audit_events"]), /audit_events is listed for kuriko_x twice/);
  await assert.rejects(applyRole(nothing, url, spec, ["user"]), /user is listed for kuriko_x twice/);
});
