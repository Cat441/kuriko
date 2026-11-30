import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isKurikoRun, type Answers } from "./config.ts";
import { kurikoRunConfig, listInstallDirs, readConfig } from "./installs.ts";
import { installUrl, writeKurikoRunFolder } from "./kuriko-run.ts";
import { checkSecretName } from "./secret.ts";

const run = {
  host: "gcp", sso: "google-workspace", project: "km-acme-0042", region: "europe-west2", domain: "acme.com", adminEmail: "ana@acme.com",
  adminsGroup: "kuriko-admins@acme.com", buildersGroup: "kuriko-builders@acme.com", dbInstanceName: "",
  managed: { name: "acme.com", contact: "ana@acme.com", operator: "kuriko-provisioner", installId: "d55440c3-8039-4e63-ba77-e112c3f90c2a", provisioner: "https://provision.kuriko.dev", web: "https://web", mcp: "https://gw/mcp" },
} satisfies Answers;

test("an install Kuriko runs is a folder with kuriko.json and policy.yaml, and no Terraform", () => {
  const root = mkdtempSync(join(tmpdir(), "kuriko-installs-"));
  writeFileSync(join(root, "kuriko-installs.json"), "{}");
  const dir = writeKurikoRunFolder(root, run, "roles:\n  kuriko-admins@acme.com: Admin\n");
  assert.deepEqual(kurikoRunConfig(dir), { project: "km-acme-0042", region: "europe-west2", web: "https://web", mcp: "https://gw/mcp" });
  assert.deepEqual(readConfig(dir), { project: "km-acme-0042", region: "europe-west2", web: "https://web", mcp: "https://gw/mcp" });
  assert.deepEqual(listInstallDirs(root, root), [dir]);
  // A rewrite never overwrites the policy.yaml someone has been changing.
  writeFileSync(join(dir, "policy.yaml"), "edited");
  writeKurikoRunFolder(root, run, "the applied one");
  assert.equal(readFileSync(join(dir, "policy.yaml"), "utf8"), "edited");
  // Anything else isn't one: an install in your own cloud has Terraform, and half a kuriko.json is nothing.
  const own = join(root, "own");
  mkdirSync(own);
  writeFileSync(join(own, "main.tf"), 'module "kuriko" {}');
  writeFileSync(join(own, "kuriko.json"), JSON.stringify(run));
  assert.equal(kurikoRunConfig(own), null);
  const half = join(root, "half");
  mkdirSync(half);
  writeFileSync(join(half, "kuriko.json"), JSON.stringify({ ...run, managed: { name: "x" } }));
  assert.equal(kurikoRunConfig(half), null);
  assert.ok(isKurikoRun(run));
  assert.equal(isKurikoRun({ ...run, managed: { name: "x", contact: "y", operator: "z" } }), false, "an operator's install (kuriko managed) isn't");
});

test("secret names: Secret Manager's rules, and never Kuriko's own", () => {
  assert.equal(checkSecretName("hubspot-token"), null);
  assert.equal(checkSecretName("SNOWFLAKE_KEY_2"), null);
  assert.match(checkSecretName("kuriko-database-url")!, /Kuriko's own/);
  assert.match(checkSecretName("Kuriko-idp-client-secret")!, /Kuriko's own/);
  assert.match(checkSecretName("has spaces")!, /letters, digits/);
  assert.match(checkSecretName("")!, /letters, digits/);
  assert.match(checkSecretName("../../etc")!, /letters, digits/);
});

test("provisioner calls only go to the provisioner this kuriko uses, whatever kuriko.json says", () => {
  assert.equal(installUrl(run), "https://provision.kuriko.dev/v1/installs/d55440c3-8039-4e63-ba77-e112c3f90c2a");
  assert.equal(installUrl({ ...run, managed: { ...run.managed, provisioner: "https://provision.kuriko.dev/" } }), installUrl(run));
  // Someone who can commit to the installs repo points it elsewhere: refused, so no identity token goes there.
  for (const provisioner of ["https://evil.example", "https://provision.kuriko.dev.evil.example", "http://provision.kuriko.dev"])
    assert.throws(() => installUrl({ ...run, managed: { ...run.managed, provisioner } }), /only sends who you are there/, provisioner);
  for (const installId of ["../../admin", "a/b", "x?y", ""]) assert.throws(() => installUrl({ ...run, managed: { ...run.managed, installId } }), /isn't one/, installId);
});
