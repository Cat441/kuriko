// The usage report from end to end, against real Postgres: counted and sent by kuriko-web as its
// own database role, to a stand-in for Kuriko's registry that writes down exactly what arrives, and a
// refusal that changes nothing but the record of it. Needs `npm run dev:up`.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { applyGatewayRole, applyPolicy, applyWebRole, connect, listUsageReports, migrate, readPolicyState, recordActivity, setToolLive, upsertTool, usageCounts, usageReportState, type Sql } from "@kuriko/db";
import { createServer, type Server } from "node:http";
import { usageReportId } from "../../apps/cli/src/release.ts";
import { sendUsageReport } from "../../apps/web/src/lib/usage-report.ts";

const PG = "postgres://kuriko:kuriko@localhost:54329";
const suffix = randomBytes(4).toString("hex");
const installDb = `kuriko_test_${suffix}`;
const password = randomBytes(18).toString("hex");
let admin: Sql;
let install: Sql;
let web: Sql;
let gatewayRole: Sql;
let registry: Server;
let url: string;
const key = `kuriko_${randomBytes(32).toString("hex")}`;
/** What reached the stand-in registry: the ID it was sent with, and the body exactly as it arrived. */
const received: { id: string; body: string }[] = [];

const now = new Date();
const day = now.toISOString().slice(0, 10);
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);

before(async () => {
  admin = connect(`${PG}/kuriko`, { max: 1 });
  await admin.unsafe(`create database ${installDb}`);
  install = connect(`${PG}/${installDb}`);
  await migrate(install);
  await install`create table "user" (id text primary key, name text not null, email text not null unique, "idpGroups" jsonb)`;

  // Three tools, two published. Deploys: ana twice and BOB once lately (one failed), cam 40 days ago.
  for (const id of ["one", "two", "three"]) await upsertTool(install, { id, kind: "app", name: id, description: "secret plans", ownerEmail: "ana@acme.com", needs: [] });
  for (const id of ["one", "two"]) await setToolLive(install, id, { revision: `${id}-r`, url: "http://x" });
  for (const [id, by, state, at] of [["d1", "ana@acme.com", "ready", ago(1)], ["d2", "Ana@acme.com", "ready", ago(2)], ["d3", "bob@acme.com", "failed", ago(29)], ["d4", "cam@acme.com", "ready", ago(40)]] as const) {
    await install`insert into deployments (id, tool_id, created_by, state, source_id, upload_until, created_at) values (${id}, 'one', ${by}, ${state}, 's', ${at}, ${at})`;
  }
  const use = (email: string, at: Date, opens: number) => ({ toolId: "one", email, day: at.toISOString().slice(0, 10), opens, actions: 0, minutes: 1, denied: 0, firstAt: at, lastAt: at });
  // dan and eve opened it lately; fay only had it open (no open counted); gil 31 days ago.
  await recordActivity(install, [use("dan@acme.com", now, 2), use("dan@acme.com", ago(3), 1), use("eve@acme.com", ago(29), 1), use("fay@acme.com", now, 0), use("gil@acme.com", ago(31), 5)]);

  const role = `usage_web_${suffix}`;
  await applyWebRole(install, `postgres://${role}:${password}@/x?host=/cloudsql/x`, ["user"]);
  web = connect(`postgres://${role}:${password}@localhost:54329/${installDb}`);
  const gw = `usage_gw_${suffix}`;
  await applyGatewayRole(install, `postgres://${gw}:${password}@/x?host=/cloudsql/x`);
  gatewayRole = connect(`postgres://${gw}:${password}@localhost:54329/${installDb}`);

  registry = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method !== "POST" || req.url !== "/api/usage") return void res.writeHead(404).end();
    received.push({ id: (req.headers.authorization ?? "").replace(/^Bearer /, ""), body });
    res.writeHead(204).end();
  });
  await new Promise<void>((resolve) => registry.listen(0, resolve));
  url = `http://localhost:${(registry.address() as { port: number }).port}/api/usage`;
});

after(async () => {
  registry?.close();
  for (const sql of [web, gatewayRole, install]) await sql?.end();
  await admin.unsafe(`drop database if exists ${installDb} with (force)`);
  for (const r of [`usage_web_${suffix}`, `usage_gw_${suffix}`]) await admin.unsafe(`drop role if exists ${r}`);
  await admin.end();
});

const settings = () => ({ url, id: usageReportId(key) });
const quiet = { log: () => {}, now };

test("counts people once each, over 30 days, and published tools", async () => {
  assert.deepEqual(await usageCounts(web, now), { builders30d: 2, publishedTools: 2, openers30d: 2 });
});

test("nothing is sent, or recorded, by an install without a report ID or a version", async () => {
  assert.equal(await sendUsageReport(web, null, "0.15.0", quiet), "off");
  assert.equal(await sendUsageReport(web, settings(), null, quiet), "off");
  assert.deepEqual(await listUsageReports(web), []);
});

test("nothing is sent in the first day, so admins can turn it off before anything leaves", async () => {
  const never: typeof fetch = async () => assert.fail("nothing should be sent");
  const { startsAt, on } = await usageReportState(web);
  assert.equal(on, true);
  const [m] = await install`select applied_at from schema_migrations where version = '0025_usage_report_setting.sql'`;
  assert.equal(startsAt.getTime(), m!.applied_at.getTime() + 86_400_000);
  for (const at of [new Date(), new Date(startsAt.getTime() - 1000)]) {
    assert.equal(await sendUsageReport(web, settings(), "0.15.0", { log: () => {}, now: at, fetch: never }), "waiting");
  }
  assert.deepEqual(await listUsageReports(web), []);
  // The rest of these tests are of an install past its first day.
  await install`update schema_migrations set applied_at = now() - interval '10 days' where version = '0025_usage_report_setting.sql'`;
});

test("policy.yaml's usage_report: off sends and records nothing, from the next check; on again resumes", async () => {
  const never: typeof fetch = async () => assert.fail("nothing should be sent");
  const policy = await readPolicyState(install);
  await applyPolicy(install, { ...policy, usageReport: "off" }, { by: "ops@acme.com" });
  assert.equal((await readPolicyState(web)).usageReport, "off");
  assert.equal(await sendUsageReport(web, settings(), "0.15.0", { ...quiet, fetch: never }), "off");
  assert.deepEqual(await listUsageReports(web), []);
  const [audit] = await install`select detail from audit_events where target = 'setting:usage_report' order by id desc limit 1`;
  assert.match(audit!.detail, /usage report off/);
  await applyPolicy(install, { ...policy, usageReport: "on" }, { by: "ops@acme.com" });
  assert.equal((await usageReportState(web)).on, true);
});

test("a refused report is recorded for admins and tried again later, with the same body", async () => {
  const bodies: string[] = [];
  const refuse: typeof fetch = async (_url, init) => (bodies.push(String(init?.body)), new Response("no", { status: 401 }));
  assert.equal(await sendUsageReport(web, settings(), "0.15.0", { ...quiet, fetch: refuse }), "failed");
  let [row] = await listUsageReports(web);
  assert.equal(row!.sentAt, null);
  assert.equal(row!.error, "Kuriko answered 401");
  assert.equal(row!.body, bodies[0]);
  assert.equal(await sendUsageReport(web, settings(), "0.15.0", quiet), "not-due", "not again within the hour");

  await install`update usage_reports set attempted_at = now() - interval '2 hours'`;
  await install`update tools set live_revision = null where id = 'two'`; // the counts have moved on
  assert.equal(await sendUsageReport(web, settings(), "0.15.0", quiet), "sent");
  [row] = await listUsageReports(web);
  assert.ok(row!.sentAt);
  assert.equal(row!.error, null);
  assert.equal(row!.body, bodies[0], "the retry sends what was first recorded");
  await install`update tools set live_revision = 'two-r' where id = 'two'`;
});

test("what reaches Kuriko is exactly what admins are shown, and holds no names or contents", async () => {
  const [row] = await listUsageReports(web);
  assert.deepEqual(JSON.parse(row!.body), { format: 1, day, version: "0.15.0", builders30d: 2, publishedTools: 2, openers30d: 2 });
  assert.doesNotMatch(row!.body, /@|acme|secret plans|one|two/);
  assert.deepEqual(received, [{ id: usageReportId(key), body: row!.body }], "byte for byte what admins see, with the report ID, never the key");
});

test("once a day: sent already, nothing more, however many instances ask", async () => {
  const results = await Promise.all(Array.from({ length: 5 }, () => sendUsageReport(web, settings(), "0.15.0", quiet)));
  assert.deepEqual(results, Array(5).fill("not-due"));
  const tomorrow = new Date(now.getTime() + 86_400_000);
  const raced = await Promise.all(Array.from({ length: 5 }, () => sendUsageReport(web, settings(), "0.15.0", { ...quiet, now: tomorrow })));
  assert.deepEqual(raced.sort(), ["not-due", "not-due", "not-due", "not-due", "sent"]);
});

test("a registry that's down, or a database error, never throws", async () => {
  const day3 = new Date(now.getTime() + 2 * 86_400_000);
  assert.equal(await sendUsageReport(web, { url: "http://localhost:1/api/usage", id: "0".repeat(64) }, "0.15.0", { ...quiet, now: day3 }), "failed");
  assert.equal(await sendUsageReport(gatewayRole, settings(), "0.15.0", quiet), "failed");
});

test("the gateway's database role can't touch the reports", async () => {
  for (const q of ["select * from usage_reports", "insert into usage_reports (day, body) values ('2030-01-01', 'x')", "delete from usage_reports"]) {
    await assert.rejects(gatewayRole.unsafe(q), /permission denied/, q);
  }
});
