// kuriko-web's own database role, against real Postgres: everything its pages and sign-in do works
// as that role, and nothing past it does (no connection tokens, no rewriting the audit log or
// policy). Issues are covered in issues.test.ts, also as this role. Needs `npm run dev:up`.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  adminCounts, adminPeople, applyWebRole, checkedRecently, connect, latestReview, listReviews, connectorUsage, consumeAdminCheck, dataDecisionsByDay, getTool, listAccessRequests, listConnectors, listDeployments,
  listPublications, listTools, loadPolicy, migrate, myConnections, people, readPolicyState, recentAudit, recentPolicyApplies, startAdminCheck, unreadIssues, upsertTool, type Sql,
} from "@kuriko/db";

const PG = "postgres://kuriko:kuriko@localhost:54329";
const ROLE = "kuriko_web_test";
const PASSWORD = randomBytes(18).toString("hex");
const URL_ = `postgres://${ROLE}:${PASSWORD}@/kuriko?host=/cloudsql/x`;
/** Better Auth's tables, as kuriko-web's migrate job would list them (stand-ins here). */
const AUTH_TABLES = ["user", "session", "account", "verification", "jwks"];
let admin: Sql;
let owner: Sql;
let web: Sql;
let dbName: string;

before(async () => {
  dbName = `kuriko_test_${randomBytes(4).toString("hex")}`;
  admin = connect(`${PG}/kuriko`, { max: 1 });
  await admin.unsafe(`create database ${dbName}`);
  owner = connect(`${PG}/${dbName}`);
  await migrate(owner);
  await owner.begin(async (tx) => tx.unsafe(await readFile(new URL("../../dev/seed.sql", import.meta.url), "utf8")));
  await owner`create table "user" (id text primary key, name text not null, email text not null unique, "idpGroups" jsonb, "createdAt" timestamptz not null default now(), "updatedAt" timestamptz not null default now())`;
  await owner`create table session (id text primary key, token text not null, "userId" text not null references "user"(id), "createdAt" timestamptz not null default now(), "expiresAt" timestamptz not null default now() + interval '1 day')`;
  await owner`create table account (id text primary key, "userId" text not null, "accessToken" text)`;
  await owner`create table verification (id text primary key, value text)`;
  await owner`create table jwks (id text primary key, "privateKey" text not null)`;
  await owner`insert into "user" (id, name, email, "idpGroups") values ('u1', 'Dan Sales', 'dan@kuriko.test', '["sales-team"]')`;
  await upsertTool(owner, { id: "deals", kind: "app", name: "Deals", description: "", ownerEmail: "dan@kuriko.test", needs: [] });
  await owner`insert into user_connections (email, connector_id, token, account) select 'dan@kuriko.test', id, '\\x00ff', 'dan@crm' from connectors limit 1`;
  await owner`insert into audit_events (actor, action, target, result) values ('dan@kuriko.test', 'query_data', 'demo-db/deals', 'allowed')`;
  await applyWebRole(owner, URL_, AUTH_TABLES);
  web = connect(`postgres://${ROLE}:${PASSWORD}@localhost:54329/${dbName}`);
});

after(async () => {
  await web?.end();
  await owner?.end();
  await admin?.unsafe(`drop database if exists ${dbName} with (force)`);
  await admin?.end();
});

describe("kuriko-web's database role", () => {
  test("every page's reads work", async () => {
    assert.ok((await listTools(web)).some((t) => t.id === "deals"));
    assert.equal((await getTool(web, "deals"))!.name, "Deals");
    await listDeployments(web, "deals");
    await listPublications(web, "deals");
    assert.ok((await listConnectors(web)).length > 0);
    assert.ok((await loadPolicy(web)).groups.length > 0);
    await readPolicyState(web);
    await recentPolicyApplies(web);
    await listAccessRequests(web);
    assert.ok((await recentAudit(web)).length > 0);
    await dataDecisionsByDay(web);
    assert.equal((await adminCounts(web)).people, 1);
    assert.equal((await adminPeople(web))[0]!.name, "Dan Sales");
    assert.deepEqual((await people(web)).map((p) => p.email), ["dan@kuriko.test"]);
    assert.ok(Object.values(await connectorUsage(web)).some((u) => u.connected === 1));
    assert.equal((await myConnections(web, "dan@kuriko.test"))[0]!.account, "dan@crm");
    await unreadIssues(web, "deals", "dan@kuriko.test");
    // Reviews before a change reaches everyone (S7): listed here, decided only through the gateway.
    await owner`insert into publish_reviews (id, tool_id, kind, requested_by) values ('r-0123456789', 'deals', 'share', 'dan@kuriko.test')`;
    assert.equal((await listReviews(web)).pending[0]!.id, "r-0123456789");
    assert.equal((await latestReview(web, "deals"))!.status, "pending");
    assert.equal(await checkedRecently(web, { userId: "u1", path: "/admin/reviews" }), false);
    // Raw queries in lib/ and app/: sign-in, the client allowlist, groups, connect pages.
    await web`select client from mcp_clients`;
    await web`select name, kind, config from connectors`;
    await web`select idp_group as g from role_rules union select idp_group from idp_group_links`;
    await web`select max("createdAt") as at from session where "userId" = 'u1'`;
    await web`update "user" set "idpGroups" = '["sales-team"]', "updatedAt" = now() where id = 'u1'`;
  });

  test("Better Auth's tables are its own: sign-ins, sessions and keys come and go", async () => {
    await web`insert into session (id, token, "userId") values ('s1', 't1', 'u1'), ('s2', 't2', 'u1')`;
    await web`insert into jwks (id, "privateKey") values ('k1', 'x')`;
    await web`delete from jwks where id = 'k1'`;
    await web`insert into verification (id, value) values ('v1', 'x')`;
    // An admin page's check through the IdP, finished by a new session.
    await owner`update session set "createdAt" = now() - interval '1 minute' where id = 's1'`;
    const id = await startAdminCheck(web, { userId: "u1", path: "/admin", fromSession: "s1" });
    assert.equal(await consumeAdminCheck(web, { id, userId: "u1", path: "/admin", sessionId: "s2" }), true);
  });

  const denied = /permission denied/;

  test("never sees connection tokens: only who someone connected as", async () => {
    await assert.rejects(web`select token from user_connections`, denied);
    await assert.rejects(web`select * from user_connections`, denied);
    await assert.rejects(web`delete from user_connections`, denied);
    await assert.rejects(web`select * from connect_states`, denied);
  });

  test("reads the audit log, and can't add to it, change it or remove from it", async () => {
    await assert.rejects(web`insert into audit_events (actor, action, target, result) values ('x', 'x', 'x', 'allowed')`, denied);
    await assert.rejects(web`update audit_events set result = 'denied'`, denied);
    await assert.rejects(web`delete from audit_events`, denied);
  });

  test("can't change policy, tools, deploys or the gateway's state", async () => {
    await assert.rejects(web`insert into role_rules (idp_group, role) values ('me', 'Admin')`, denied);
    await assert.rejects(web`delete from grants`, denied);
    await assert.rejects(web`update connectors set config = '{}'`, denied);
    await assert.rejects(web`update tools set owner_email = 'me@kuriko.test'`, denied);
    await assert.rejects(web`update deployments set state = 'ready'`, denied);
    await assert.rejects(web`select * from tool_records`, denied);
    await assert.rejects(web`select * from tool_record_changes`, denied); // what Claude's changes replaced is records' data too
    await assert.rejects(web`select * from people`, denied);
    // Approving goes through the gateway, which checks the admin and makes the change: never directly.
    await assert.rejects(web`update publish_reviews set status = 'approved'`, denied);
    await assert.rejects(web`insert into publish_reviews (id, tool_id, kind, requested_by) values ('r-9999999999', 'deals', 'share', 'x')`, denied);
    // Archiving and deleting go through the gateway too; Admin → Tools only lists what was deleted.
    await assert.rejects(web`update tools set status = 'archived', archived_at = now(), archived_by = 'me'`, denied);
    await assert.rejects(web`delete from tools`, denied);
    await assert.rejects(web`insert into deleted_tools (id, name, owner_email, records, deploys, deleted_by) values ('x', 'x', 'x', 0, 0, 'x')`, denied);
    await web`select id from deleted_tools`;
    await assert.rejects(web`create table mine (x int)`, denied);
  });

  test("analytics: reads how tools are used and who added records when, never what's in them", async () => {
    await web`select email, day, opens, minutes from tool_activity`;
    await web`select tool_id, collection, created_by, created_at, count(*) from tool_records group by 1, 2, 3, 4`;
    await assert.rejects(web`select data from tool_records`, denied);
    await assert.rejects(web`insert into tool_activity (tool_id, email, day, first_at, last_at) values ('deals', 'x', now(), now(), now())`, denied);
    await assert.rejects(web`update tool_activity set opens = 0`, denied);
  });

  test("a Better Auth table named like one of Kuriko's is refused, not granted", async () => {
    await assert.rejects(applyWebRole(owner, URL_, [...AUTH_TABLES, "audit_events"]), /clash with Kuriko's: audit_events/);
  });
});
