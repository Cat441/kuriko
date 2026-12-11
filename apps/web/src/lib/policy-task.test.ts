import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { parsePolicy, secretRefIn } from "@kuriko/access";
import { appliedBy, checkSecretsListed, policyTask } from "./policy-task.ts";

const file = "roles:\n  admins@acme.com: Admin\n";
const b64 = Buffer.from(file).toString("base64");

test("the file is passed in base64, gzipped or not", () => {
  assert.deepEqual(policyTask(["plan", b64]), { mode: "plan", text: file, hash: undefined, by: undefined, accessChecked: false });
  assert.equal(policyTask(["plan", gzipSync(file).toString("base64")]).text, file);
  assert.deepEqual(policyTask(["apply", b64, "abc", "--by=ops@acme.com", "--access-checked"]), { mode: "apply", text: file, hash: "abc", by: "ops@acme.com", accessChecked: true });
});

test("anything else is refused, apply without a plan's hash included", () => {
  for (const argv of [[], ["plan"], ["apply", b64], ["plan", b64, "abc"], ["apply", b64, "abc", "more"], ["destroy", b64]]) assert.throws(() => policyTask(argv), /usage:/, argv.join(" "));
  assert.throws(() => policyTask(["plan", "roles: {}"]), /base64/);
  assert.throws(() => policyTask(["plan", b64, "--force"]), /Unknown option: --force/);
});

const crm = (secret: string) =>
  parsePolicy(
    { connectors: { crm: { name: "CRM", kind: "api", base_url: "https://api.crm.example", secret, resources: { deals: "/deals" } } } },
    (n) => (n.startsWith("projects/") ? n : `projects/acme-1/secrets/${n}`),
  );

test("every secret the file names must be one the module lets the gateway read", () => {
  checkSecretsListed(crm("crm-token"), "acme-1", '["crm-token"]');
  checkSecretsListed(crm("crm-token"), "acme-1", '["projects/acme-1/secrets/crm-token"]');
  checkSecretsListed(crm("projects/data-prod/secrets/key"), "acme-1", '["projects/data-prod/secrets/key"]');
  assert.throws(() => checkSecretsListed(crm("crm-token"), "acme-1", "[]"), /isn't allowed to read projects\/acme-1\/secrets\/crm-token[\s\S]*data_source_secrets = \["crm-token"\]/);
  // The same name in another project is another secret.
  assert.throws(() => checkSecretsListed(crm("projects/data-prod/secrets/crm-token"), "acme-1", '["crm-token"]'), /isn't allowed to read/);
});

test("on Azure the module lists full Key Vault addresses, and a missing one is asked for in the module's form", () => {
  const vault = "https://acme-kv.vault.azure.net";
  const want = parsePolicy({ connectors: { crm: { name: "CRM", kind: "api", base_url: "https://api.crm.example", secret: "crm-token", resources: { deals: "/deals" } } } }, secretRefIn(vault));
  checkSecretsListed(want, vault, `["${vault}/secrets/crm-token"]`);
  assert.throws(() => checkSecretsListed(want, vault, `["https://data-kv.vault.azure.net/secrets/crm-token"]`), /isn't allowed to read https:\/\/acme-kv[\s\S]*data_source_secrets = \[\{ name = "crm-token" \}\]/);
});

test("a module older than the image can't check secrets, and says so only when the file has some", () => {
  assert.throws(() => checkSecretsListed(crm("crm-token"), "acme-1", undefined), /module is older than its migrate image/);
  checkSecretsListed(parsePolicy({}, (n) => n), "acme-1", undefined);
});

const started = (who: string) => ({ startedBy: async () => who });
const cannot = { startedBy: async () => Promise.reject(new Error("denied")) };

test("the audit log names who Google says started the run, never only who the caller says", async () => {
  assert.equal(await appliedBy(started("ops@acme.com"), undefined), "ops@acme.com");
  assert.equal(await appliedBy(started("ops@acme.com"), "Ops@acme.com"), "ops@acme.com");
  assert.equal(await appliedBy(started("provisioner@kuriko.iam.gserviceaccount.com"), "ana@acme.com"), "ana@acme.com (via provisioner@kuriko.iam.gserviceaccount.com)");
});

test("when who started it can't be read: a claimed name is marked, and without one nothing is applied", async () => {
  assert.equal(await appliedBy(cannot, "ops@acme.com"), "ops@acme.com (not verified)");
  await assert.rejects(appliedBy(cannot, undefined), /Nothing was applied[\s\S]*Terraform module/);
});
