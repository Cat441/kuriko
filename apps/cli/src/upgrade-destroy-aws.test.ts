import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AWS_OWN_SECRETS, AWS_UNLOCK, AWS_UNLOCK_FIELDS, awsDeletes } from "./destroy-aws.ts";
import { checkUnlockPlan } from "./destroy.ts";
import { KURIKO_SECRETS } from "./secrets.ts";
import { MIGRATE_TARGETS } from "./upgrade-aws.ts";
import type { Answers, AwsAnswers } from "./config.ts";

const tf = (f: string) => readFileSync(new URL(`../../../infra/terraform/aws/${f}`, import.meta.url), "utf8");
const all = ["main.tf", "apps.tf", "database.tf", "events.tf", "images.tf", "network.tf", "front-door.tf"].map(tf).join("\n") + tf("tools/main.tf");
const declared = (address: string) => {
  const [, type, name] = /\.([a-z0-9_]+)\.([a-z0-9_]+)(\[.*\])?$/.exec(address)!;
  return new RegExp(`resource "${type}" "${name}"`).test(all);
};

test("protection-off targets the module's guarded resources, and each follows deletion_protection", () => {
  for (const t of AWS_UNLOCK) assert.ok(declared(t), t);
  for (const [file, setting] of [["database.tf", "deletion_protection"], ["images.tf", "force_delete"], ["events.tf", "recovery_window_in_days"], ["main.tf", "force_destroy"]] as const)
    assert.match(tf(file), new RegExp(`${setting}\\s+=.*var\\.deletion_protection`), `${file} ${setting}`);
  assert.match(tf("tools/main.tf"), /force_destroy = var\.force_destroy/);
});

test("protection-off may change only the settings that follow deletion_protection", () => {
  const rc = (address: string, before: Record<string, unknown>, after: Record<string, unknown>) => ({ address, change: { actions: ["update"], before, after } });
  const ok = { resource_changes: [rc("module.kuriko.aws_db_instance.kuriko", { deletion_protection: true, skip_final_snapshot: false, final_snapshot_identifier: "kuriko-i-final", engine_version: "17" }, { deletion_protection: false, skip_final_snapshot: true, final_snapshot_identifier: null, engine_version: "17" })] };
  assert.deepEqual(checkUnlockPlan(ok, AWS_UNLOCK_FIELDS), []);
  const drift = { resource_changes: [rc("module.kuriko.aws_db_instance.kuriko", { deletion_protection: true, instance_class: "db.t4g.micro" }, { deletion_protection: false, instance_class: "db.t4g.small" })] };
  assert.deepEqual(checkUnlockPlan(drift, AWS_UNLOCK_FIELDS), ["module.kuriko.aws_db_instance.kuriko would also change instance_class"]);
});

test("destroy deletes exactly the secrets install made, never the IdP's or the access key", () => {
  assert.deepEqual([...AWS_OWN_SECRETS].sort(), KURIKO_SECRETS.map((s) => s.name).sort());
  assert.ok(!AWS_OWN_SECRETS.some((s) => /idp|release/.test(s)));
});

test("destroy lists what goes, from the install's state", () => {
  const r = (type: string, name: string, mode = "managed") => ({ address: `module.kuriko.${mode === "data" ? "data." : ""}${type}.${name}`, mode, type, values: {} });
  const a = { project: "kuriko-i", aws: { domains: { web: "app.acme.com", gateway: "mcp.acme.com", tools: "acme-tools.com" } } } as unknown as Answers & { aws: AwsAnswers };
  // The tools' bucket sits a module deeper (module.kuriko.module.tools): it must still be listed.
  const bucket = { address: "module.kuriko.module.tools.aws_s3_bucket.tools", mode: "managed", type: "aws_s3_bucket", values: {} };
  const kuriko = { resources: [r("aws_db_instance", "kuriko"), r("aws_cloudfront_distribution", "kuriko"), r("aws_caller_identity", "this", "data")], child_modules: [{ resources: [bucket] }] };
  const state = { values: { root_module: { child_modules: [kuriko] } } };
  const lines = awsDeletes(state as never, a);
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /database kuriko-i.*No final snapshot/);
  assert.match(lines[1]!, /app\.acme\.com, mcp\.acme\.com and \*\.acme-tools\.com/);
  assert.match(lines[2]!, /tools' bucket/);
  assert.throws(() => awsDeletes({ values: { root_module: { child_modules: [{ resources: [r("aws_caller_identity", "this", "data")] }] } } } as never, a), /no Kuriko resources/);
});

test("an upgrade's first step moves only the migrate task, with the copy of the images it runs", () => {
  for (const t of MIGRATE_TARGETS) assert.ok(declared(t), t);
  // The task waits for the copy, so the new images are there before it can run them.
  assert.match(tf("apps.tf"), /resource "aws_ecs_task_definition" "apps" \{[\s\S]*?depends_on = \[terraform_data\.copy\]/);
  assert.match(tf("images.tf"), /triggers_replace = \[[^\]]*local\.migrate_version/);
});

test("an upgrade may run the image copy again, but never delete it", async () => {
  const { planDeletes } = await import("./config.ts");
  const rc = (actions: string[]) => ({ resource_changes: [{ address: "module.kuriko.terraform_data.copy[0]", change: { actions } }] });
  assert.deepEqual(planDeletes(rc(["delete", "create"]) as never), []);
  assert.deepEqual(planDeletes(rc(["delete"]) as never), ["module.kuriko.terraform_data.copy[0]"]);
});
