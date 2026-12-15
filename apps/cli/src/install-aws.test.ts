import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awsStateBucket, idpOrigins, readAwsDataSourceSecrets, renderAwsMain, renderAwsTfvars, withAwsDataSourceSecrets, type Answers, type AwsAnswers } from "./config.ts";
import { zoneFor } from "./aws.ts";
import { AWS_SECRET_TARGETS, awsSourceSecrets } from "./aws-secrets.ts";
import { isGroupName, toolsDomainProblem } from "./install-aws.ts";
import { installCloud, installStatus, readConfig } from "./installs.ts";
import { installWhere } from "./jobs.ts";
import { readPolicyFile, renderPolicyFile } from "./policy.ts";
import { ANSWERS, loadAnswers } from "./steps.ts";

const read = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const ACCOUNT = "123456789012";
const POOL = "https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_AbCdEf";
const a: Answers & { aws: AwsAnswers } = {
  host: "aws",
  sso: "oidc",
  idp: { provider: "other", issuer: POOL, groupsClaim: "cognito:groups" },
  project: "kuriko-i",
  region: "eu-west-1",
  domain: "acme.com",
  adminEmail: "",
  adminsGroup: "kuriko-admins",
  buildersGroup: "kuriko-builders",
  groupsChosen: true,
  dbInstanceName: "kuriko-i",
  idpClientId: "4abc5def6ghi",
  clients: ["claude-code"],
  aws: {
    account: ACCOUNT,
    stateBucket: awsStateBucket("kuriko-i", ACCOUNT, "eu-west-1"),
    domains: { web: "kuriko.acme.com", gateway: "kuriko-mcp.acme.com", tools: "acme-tools.com" },
    zones: { web: "Z0123ABC", tools: "Z0456DEF" },
    trustedOrigins: ["https://acme.auth.eu-west-1.amazoncognito.com"],
  },
};
const release = { registry: "registry.kuriko.dev", repository: "usekuriko", username: "kuriko", reportId: "a".repeat(64) };
const moduleBlock = (main: string) => /module "kuriko" \{([\s\S]*?)\n\}/.exec(main)![1]!;

test("main.tf uses only settings the AWS module has, refuses other accounts, and holds no secrets", () => {
  const vars = read("infra/terraform/aws/variables.tf");
  const main = renderAwsMain(a, "./.kuriko/module", release);
  const names = [...moduleBlock(main).matchAll(/^\s{2}([a-z_]+)\s*=/gm)].map((m) => m[1]!);
  assert.ok(names.length >= 8, names.join());
  for (const name of names) if (!["source", "providers"].includes(name)) assert.match(vars, new RegExp(`variable "${name}"`), `the module has no setting ${name}`);
  // Each object setting's keys too.
  const keys = (v: string) => /\{([\s\S]*?)\n\s{2}\}/.exec(new RegExp(`${v} = \\{[\\s\\S]*?\\n  \\}`).exec(moduleBlock(main))![0])![1]!;
  for (const [setting, inVars] of [["release", /variable "release"[\s\S]*?\n\}/], ["idp", /variable "idp"[\s\S]*?\n\}/]] as const) {
    const declared = inVars.exec(vars)![0];
    for (const [, k] of keys(setting).matchAll(/^\s+([a-z_]+)\s*=/gm)) assert.match(declared, new RegExp(`\\b${k}\\s*=`), `${setting} has no ${k}`);
  }
  assert.match(main, /backend "s3" \{[\s\S]*bucket\s+= "kuriko-i-tfstate-123456789012-eu-west-1"[\s\S]*region\s+= "eu-west-1"[\s\S]*use_lockfile = true/);
  assert.equal([...main.matchAll(/allowed_account_ids = \["123456789012"\]/g)].length, 2, "both providers refuse any other account");
  assert.match(main, /alias\s+= "us_east_1"\n\s+region\s+= "us-east-1"/);
  assert.match(main, /dns\s+= \{ zone_id = "Z0123ABC", tools_zone_id = "Z0456DEF" \}/);
  assert.match(main, /trusted_origins = \["https:\/\/acme\.auth\.eu-west-1\.amazoncognito\.com"\]/);
  assert.match(main, /groups_claim\s+= "cognito:groups"/);
  assert.match(main, /deletion_protection = var\.deletion_protection/);
  assert.match(main, /report_id\s+= var\.release_report_id/);
  assert.match(main, /data_source_secrets = \[\]/);
  assert.doesNotMatch(main, /copy\s+=/);
  assert.doesNotMatch(main, /secret\s*=\s*"|password/i);
  assert.doesNotMatch(renderAwsMain(a, "m", { ...release, reportId: undefined }), /release_report_id/);
});

test("a development install's main.tf copies nothing: its images are pushed by hand", () => {
  const main = renderAwsMain(a, "m", null);
  assert.match(main, /copy\s+= false/);
  assert.doesNotMatch(main, /registry\s+=|release_report_id/);
  assert.equal(renderAwsTfvars(a, "aws-test", null), `kuriko_version = "aws-test"\nidp_client_id  = "${a.idpClientId}"\n`);
  assert.match(renderAwsTfvars(a, "0.20.0", release, "0.21.0"), /^migrate_version = "0.21.0"$/m);
});

test("the state bucket's name fits S3's rules for the longest prefix and region", () => {
  const name = awsStateBucket("a".repeat(20), ACCOUNT, "ap-southeast-4");
  assert.ok(name.length <= 63, name);
  assert.match(name, /^[a-z0-9][a-z0-9-]*[a-z0-9]$/);
});

test("data_source_secrets: read back as written, rewritten in place, and refused when it isn't a plain list", () => {
  const main = renderAwsMain({ ...a, aws: { ...a.aws, dataSourceSecrets: ["crm-token", "arn:aws:secretsmanager:us-east-1:210987654321:secret:shared-AbCdEf"] } }, "m", release);
  assert.deepEqual(readAwsDataSourceSecrets(main), ["arn:aws:secretsmanager:us-east-1:210987654321:secret:shared-AbCdEf", "crm-token"]);
  const changed = withAwsDataSourceSecrets(main, ["hubspot-token"]);
  assert.deepEqual(readAwsDataSourceSecrets(changed), ["hubspot-token"]);
  assert.equal(changed.replace(/data_source_secrets = .*/, ""), main.replace(/data_source_secrets = .*/, ""));
  assert.equal(readAwsDataSourceSecrets(main.replace(/data_source_secrets = .*/, "data_source_secrets = var.secrets")), null);
});

test("policy.yaml's secrets become the module's list: names for the install's own, ARNs for others", () => {
  const store = `arn:aws:secretsmanager:eu-west-1:${ACCOUNT}:secret:`;
  const elsewhere = "arn:aws:secretsmanager:us-east-1:210987654321:secret:shared-AbCdEf";
  assert.deepEqual(awsSourceSecrets([`${store}crm-token`, elsewhere, `${store}crm-token`], store), [elsewhere, "crm-token"]);
  const tf = read("infra/terraform/aws/apps.tf");
  for (const t of AWS_SECRET_TARGETS) assert.match(tf, new RegExp(`resource "${t.split(".")[2]}" "${t.split(".")[3]}"`), t);
});

test("trusted origins: where the IdP keeps its endpoints, besides its issuer", () => {
  const cognito = {
    issuer: POOL,
    authorization_endpoint: "https://acme.auth.eu-west-1.amazoncognito.com/oauth2/authorize",
    token_endpoint: "https://acme.auth.eu-west-1.amazoncognito.com/oauth2/token",
    userinfo_endpoint: "https://acme.auth.eu-west-1.amazoncognito.com/oauth2/userInfo",
    jwks_uri: `${POOL}/.well-known/jwks.json`,
  };
  assert.deepEqual(idpOrigins(POOL, cognito), ["https://acme.auth.eu-west-1.amazoncognito.com"]);
  const okta = { issuer: "https://acme.okta.com", token_endpoint: "https://acme.okta.com/oauth2/v1/token", jwks_uri: "https://acme.okta.com/oauth2/v1/keys" };
  assert.deepEqual(idpOrigins("https://acme.okta.com/", okta), []);
  assert.throws(() => idpOrigins("https://acme.okta.com", { ...okta, issuer: "https://evil.example" }), /another issuer/);
  assert.throws(() => idpOrigins(POOL, { ...cognito, token_endpoint: "http://acme.auth.eu-west-1.amazoncognito.com/token" }), /isn't https/);
});

test("names go in the Route 53 zone that is the longest ending of them", () => {
  const zones = [{ id: "Z1", name: "acme.com" }, { id: "Z2", name: "kuriko.acme.com" }, { id: "Z3", name: "acme-tools.com" }];
  assert.equal(zoneFor(zones, "app.kuriko.acme.com")?.id, "Z2");
  assert.equal(zoneFor(zones, "kuriko-mcp.acme.com")?.id, "Z1");
  assert.equal(zoneFor(zones, "ACME-TOOLS.com")?.id, "Z3");
  assert.equal(zoneFor(zones, "notacme.com"), null);
});

test("the tools domain is held to the gateway's own rule: a site of its own", () => {
  assert.equal(toolsDomainProblem("acme-tools.com", "kuriko.acme.com", "kuriko-mcp.acme.com"), null);
  assert.match(toolsDomainProblem("tools.acme.com", "kuriko.acme.com", "kuriko-mcp.acme.com")!, /same site/);
  assert.match(toolsDomainProblem("co.uk", "kuriko.acme.com", "kuriko-mcp.acme.com")!, /public suffix/);
  assert.match(toolsDomainProblem("tools.acme.com", "kuriko.acme.com", "mcp.acme-mcp.com")!, /same site as kuriko\.acme\.com/);
});

test("group names go into policy.yaml as they are, so only ones that need no quoting", () => {
  for (const ok of ["kuriko-admins", "Kuriko Admins", "eng/platform", "admins@acme.com"]) assert.ok(isGroupName(ok), ok);
  for (const bad of ["", " admins", "admins ", "a: b", "#admins", "a\nb", "[x]"]) assert.equal(isGroupName(bad), false, JSON.stringify(bad));
});

test("an AWS install's policy.yaml keeps credentials in Secrets Manager and has no BigQuery", () => {
  const text = renderPolicyFile(a);
  assert.match(text, /^  kuriko-admins: Admin$/m);
  assert.match(text, /^  kuriko-builders: Builder$/m);
  assert.doesNotMatch(text, /Secret Manager\b|bigquery/i);
  assert.match(text, /Secrets Manager/);
  assert.match(text, /data_source_secrets/);
  const p = readPolicyFile(text, `arn:aws:secretsmanager:eu-west-1:${ACCOUNT}:secret:`);
  assert.deepEqual(p.roles.map((r) => [r.group, r.role]), [["kuriko-admins", "Admin"], ["kuriko-builders", "Builder"]]);
});

test("an AWS install's folder is found, named and placed from its own files", () => {
  const dir = mkdtempSync(join(tmpdir(), "kuriko-aws-"));
  writeFileSync(join(dir, "main.tf"), renderAwsMain(a, "./.kuriko/module", release));
  writeFileSync(join(dir, ANSWERS), JSON.stringify(a));
  assert.equal(installCloud(dir), "aws");
  assert.deepEqual(readConfig(dir), { project: "kuriko-i", region: "eu-west-1" });
  assert.deepEqual(installWhere(loadAnswers(dir, { aws: true })), { cloud: "aws", region: "eu-west-1", prefix: "kuriko-i" });
  assert.throws(() => loadAnswers(dir), /in AWS, where this command doesn't work yet/);
  // Answers that would put something unexpected into aws's arguments are refused.
  for (const bad of [{ project: "Kuriko" }, { region: "eu-west-1; rm" }, { aws: { ...a.aws, account: "12" } }, { aws: { ...a.aws, stateBucket: "someone-elses" } }, { aws: { ...a.aws, zones: { web: "z;1", tools: "Z1" } } }]) {
    writeFileSync(join(dir, ANSWERS), JSON.stringify({ ...a, ...bad }));
    assert.throws(() => loadAnswers(dir, { aws: true }), /doesn't describe an AWS install/, JSON.stringify(bad));
  }
});

test("an AWS install counts as installed once both apps' services exist", () => {
  const svc = (n: string) => `module.kuriko.aws_ecs_service.apps["${n}"]`;
  assert.equal(installStatus([svc("web"), svc("gateway"), "module.kuriko.aws_db_instance.kuriko"]), "installed");
  assert.equal(installStatus(["module.kuriko.aws_ecr_repository.kuriko[\"web\"]", "module.kuriko.data.aws_caller_identity.current"]), "partial");
  const tf = read("infra/terraform/aws/apps.tf");
  // Keyed by app name (web, gateway), as installStatus looks for them.
  assert.match(tf, /resource "aws_ecs_service" "apps" \{\n\s+for_each\s+= \{ for k, v in local\.apps : k => v if v\.port != null \}\n\s+name\s+= each\.key/);
});

test("an install that stopped before main.tf was written is still found, so running install again carries on", async () => {
  const { findInstallDir, listInstallDirs } = await import("./installs.ts");
  const root = mkdtempSync(join(tmpdir(), "kuriko-installs-"));
  writeFileSync(join(root, "kuriko-installs.json"), "{}");
  const dir = join(root, "kuriko-i");
  (await import("node:fs")).mkdirSync(dir);
  writeFileSync(join(dir, ANSWERS), JSON.stringify(a));
  assert.deepEqual(listInstallDirs(root, root), [dir]);
  assert.equal(findInstallDir("kuriko-i", root, root), dir);
  assert.equal(installCloud(dir), "aws");
  assert.deepEqual(readConfig(dir), { project: "kuriko-i", region: "eu-west-1" });
  // Only Azure and AWS answers count on their own; Google Cloud installs are found by their main.tf, as before.
  writeFileSync(join(dir, ANSWERS), JSON.stringify({ ...a, host: undefined }));
  assert.deepEqual(listInstallDirs(root, root), []);
});

test("replacing an ECS task definition (a new revision) isn't a delete Kuriko refuses; deleting one is", async () => {
  const { planDeletes } = await import("./config.ts");
  const rc = (address: string, actions: string[]) => ({ address, change: { actions } });
  const plan = { resource_changes: [rc('module.kuriko.aws_ecs_task_definition.apps["gateway"]', ["delete", "create"]), rc('module.kuriko.aws_ecs_task_definition.apps["web"]', ["delete"]), rc("module.kuriko.aws_db_instance.kuriko", ["delete", "create"])] };
  assert.deepEqual(planDeletes(plan as never), ['module.kuriko.aws_ecs_task_definition.apps["web"]', "module.kuriko.aws_db_instance.kuriko"]);
});
