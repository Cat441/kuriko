// policy plan and apply as the migrate job runs them (scripts/policy.ts), against real Postgres.
// Needs `npm run dev:up`.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { connect, migrate, readPolicyState, type Sql } from "@kuriko/db";
import { RESULT_PREFIX, policyTask, runPolicyTask } from "../../apps/web/src/lib/policy-task.ts";

const PG = "postgres://kuriko:kuriko@localhost:54329";
const database = `kuriko_test_${randomBytes(4).toString("hex")}`;
let admin: Sql;
let sql: Sql;

before(async () => {
  admin = connect(`${PG}/kuriko`, { max: 1 });
  await admin.unsafe(`create database ${database}`);
  sql = connect(`${PG}/${database}`);
  await migrate(sql);
});

after(async () => {
  await sql?.end();
  await admin?.unsafe(`drop database if exists ${database}`);
  await admin?.end();
});

const job = { secretStore: async () => "acme-1", startedBy: async () => "ci@acme-1.iam.gserviceaccount.com" };
const run = async (mode: "plan" | "apply", file: string, hash?: string, dataSourceSecrets = "[]") => {
  const lines = await runPolicyTask(policyTask([mode, gzipSync(file).toString("base64"), ...(hash ? [hash] : [])]), { sql, job, dataSourceSecrets });
  return { lines, result: JSON.parse(lines.at(-1)!.slice(RESULT_PREFIX.length)) };
};
const file = "roles:\n  admins@acme.com: Admin\n";
const applies = async () => (await sql`select applied_by from policy_applies order by id`).map((r) => r.applied_by);

test("plan changes nothing; apply makes the install match and records who started the run", async () => {
  const before = await readPolicyState(sql);
  const plan = await run("plan", file);
  assert.equal(plan.result.version, 1);
  assert.ok(plan.lines.includes(`Plan only: nothing was changed. Plan hash: ${plan.result.hash}`));
  assert.ok(plan.result.changes.some((c: { description: string }) => c.description.includes("admins@acme.com")));
  assert.deepEqual(await readPolicyState(sql), before);
  assert.deepEqual(await applies(), []);

  const applied = await run("apply", file, plan.result.hash);
  assert.equal(applied.result.appliedBy, "ci@acme-1.iam.gserviceaccount.com");
  assert.deepEqual((await readPolicyState(sql)).roles, [{ group: "admins@acme.com", role: "Admin" }]);
  assert.deepEqual(await applies(), ["ci@acme-1.iam.gserviceaccount.com"]);
  const [audit] = await sql`select actor from audit_events where action = 'policy_apply' order by at desc limit 1`;
  assert.equal(audit!.actor, "ci@acme-1.iam.gserviceaccount.com");
});

test("apply refuses a plan the install has moved on from, an invalid file and an unreadable secret", async () => {
  const have = await readPolicyState(sql);
  await assert.rejects(run("apply", "roles: {}\n", "0".repeat(64)), /changed after the plan/);
  await assert.rejects(run("plan", "roles:\n  a@acme.com: Owner\n"), /policy\.yaml has a problem/);
  await assert.rejects(run("plan", "roles: [unclosed"), /isn't valid YAML/);
  const secret = "connectors:\n  crm:\n    name: CRM\n    kind: api\n    base_url: https://api.crm.example\n    secret: crm-token\n    resources:\n      deals: /deals\n";
  await assert.rejects(run("plan", secret), /data_source_secrets = \["crm-token"\]/);
  assert.deepEqual(await readPolicyState(sql), have);
  assert.equal((await run("plan", secret, undefined, '["crm-token"]')).result.changes.length > 0, true);
});
