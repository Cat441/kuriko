// The `npm run try` usage report's counts, against real Postgres with Kuriko's schema: only what
// happened since the session started, and nothing but numbers and yes/no. Needs `npm run dev:up`.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { connect, migrate, recordActivity, upsertTool, type Sql } from "@kuriko/db";
import { sessionCounts } from "../../dev/local-usage.ts";

const PG = "postgres://kuriko:kuriko@localhost:54329";
const db = `kuriko_test_${randomBytes(4).toString("hex")}`;
let admin: Sql;
let sql: Sql;

const start = new Date(Date.now() - 30 * 60_000);
const at = (min: number) => new Date(start.getTime() + min * 60_000);

before(async () => {
  admin = connect(`${PG}/kuriko`, { max: 1 });
  await admin.unsafe(`create database ${db}`);
  sql = connect(`${PG}/${db}`);
  await migrate(sql);
  // kuriko-web's sign-in tables (Better Auth's), as far as the counts read them.
  await sql`create table session (id text primary key, "createdAt" timestamptz not null)`;
  await sql`create table "oauthAccessToken" (id text primary key, "clientId" text not null, "createdAt" timestamptz not null)`;
});

after(async () => {
  await sql?.end();
  await admin.unsafe(`drop database if exists ${db} with (force)`);
  await admin.end();
});

test("an empty session counts nothing", async () => {
  assert.deepEqual(await sessionCounts(sql, start), { signedIn: false, mcpConnected: false, mcpClients: [], deploys: 0, deploysReady: 0, minutesToFirstDeploy: null, published: 0, toolsOpened: 0 });
});

test("counts only what happened since the session started", async () => {
  // Before the session: a sign-in, a token, a deploy, a publish, an open. None of it counts.
  await sql`insert into session (id, "createdAt") values ('old', ${at(-60)})`;
  await sql`insert into "oauthAccessToken" (id, "clientId", "createdAt") values ('old', 'https://cursor.com/oauth/mcp-client.json', ${at(-60)})`;
  for (const id of ["one", "two"]) await upsertTool(sql, { id, kind: "app", name: id, description: "secret plans", ownerEmail: "dan@example.com", needs: [] });
  const deploy = (id: string, state: string, when: Date) =>
    sql`insert into deployments (id, tool_id, created_by, state, source_id, upload_until, created_at) values (${id}, 'one', 'dan@example.com', ${state}, 's', ${when}, ${when})`;
  const publish = (dep: string, kind: string, when: Date) =>
    sql`insert into publications (tool_id, deployment_id, revision_id, kind, by_email, at) values ('one', ${dep}, 'r', ${kind}, 'dan@example.com', ${when})`;
  await deploy("d0", "ready", at(-60));
  await publish("d0", "publish", at(-59));
  const open = (toolId: string, email: string, opens: number, when: Date) => ({ toolId, email, day: when.toISOString().slice(0, 10), opens, actions: 0, minutes: 1, denied: 0, firstAt: when, lastAt: when });
  await recordActivity(sql, [open("two", "eve@example.com", 1, at(-60))]);
  assert.deepEqual(await sessionCounts(sql, start), { signedIn: false, mcpConnected: false, mcpClients: [], deploys: 0, deploysReady: 0, minutesToFirstDeploy: null, published: 0, toolsOpened: 0 });

  // In the session: signed in, connected two MCP clients, deployed twice (one failed), published, rolled back,
  // and opened a tool (twice, by two people); someone only had the other one open.
  await sql`insert into session (id, "createdAt") values ('new', ${at(2)})`;
  // Claude Code twice (a refresh), and a client Kuriko doesn't know by name.
  for (const [id, client, min] of [["new", "https://claude.ai/oauth/claude-code-client-metadata", 5], ["new2", "https://claude.ai/oauth/claude-code-client-metadata", 9], ["mine", "https://mcp.acme-internal.com/client.json", 6]] as const)
    await sql`insert into "oauthAccessToken" (id, "clientId", "createdAt") values (${id}, ${client}, ${at(min)})`;
  await deploy("d1", "failed", at(11));
  await deploy("d2", "ready", at(15));
  await publish("d2", "publish", at(17));
  await publish("d0", "rollback", at(18));
  await recordActivity(sql, [open("one", "dan@example.com", 1, at(20)), open("one", "tariq@example.com", 2, at(21)), open("two", "priya@example.com", 0, at(22))]);

  assert.deepEqual(await sessionCounts(sql, start), { signedIn: true, mcpConnected: true, mcpClients: ["claude-code", "other"], deploys: 2, deploysReady: 1, minutesToFirstDeploy: 11, published: 1, toolsOpened: 1 });
});
