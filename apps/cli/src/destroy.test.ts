import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkUnlockPlan, inventory, KEEP } from "./destroy.ts";
import { findInstallDir, passesDeletionProtection } from "./installs.ts";

const r = (mode: "managed" | "data", type: string, name: string, values: Record<string, unknown> = {}) => ({
  address: `module.kuriko.${mode === "data" ? "data." : ""}${type}.${name}`,
  mode,
  type,
  values,
});
const state = {
  values: {
    root_module: {
      child_modules: [
        {
          resources: [
            r("data", "google_project", "this", { project_id: "acme-kuriko" }),
            // Kuriko's own secrets, which the CLI makes (S15, S17), ahead of the IdP's in state.
            r("data", "google_secret_manager_secret", "database_url", { secret_id: "kuriko-database-url" }),
            r("data", "google_secret_manager_secret", "auth_secret", { secret_id: "kuriko-auth-secret" }),
            r("data", "google_secret_manager_secret", "gateway_database_url", { secret_id: "kuriko-gateway-database-url" }),
            r("data", "google_secret_manager_secret", "web_database_url", { secret_id: "kuriko-web-database-url" }),
            r("data", "google_secret_manager_secret", "idp_client_secret", { secret_id: "kuriko-idp-client-secret" }),
            r("managed", "google_cloud_run_v2_service", "web", { name: "kuriko-web", location: "europe-west2" }),
            r("managed", "google_sql_database_instance", "kuriko", { name: "kuriko" }),
            r("managed", "google_service_account", "web", { email: "kuriko-web@acme-kuriko.iam.gserviceaccount.com" }),
            r("managed", "google_kms_key_ring", "kuriko", { name: "kuriko" }),
            r("managed", "google_kms_crypto_key", "user_tokens", { name: "user-tokens", key_ring: "projects/acme-kuriko/locations/europe-west2/keyRings/kuriko" }),
            r("managed", "google_kms_crypto_key_iam_member", "gateway"),
          ],
        },
      ],
    },
  },
};

test("inventory: what goes, and the KMS key and IdP secret that stay", () => {
  const inv = inventory(state);
  assert.equal(inv.project, "acme-kuriko");
  assert.equal(inv.region, "europe-west2");
  assert.deepEqual(inv.release.sort(), [...KEEP].sort());
  assert.deepEqual(inv.keys, ["kuriko/user-tokens"]);
  assert.equal(inv.idpSecret, "kuriko-idp-client-secret", "the IdP's secret, never one of Kuriko's own");
  // Kuriko's own secrets aren't Terraform's any more, so destroy deletes them itself.
  assert.deepEqual(inv.ownSecrets, ["kuriko-database-url", "kuriko-auth-secret", "kuriko-gateway-database-url", "kuriko-web-database-url"]);
  const text = inv.deletes.join("\n");
  for (const want of ["kuriko-web", "all its data and backups", "kuriko-auth-secret", "kuriko-database-url", "kuriko-gateway-database-url", "kuriko-web@acme-kuriko", "IAM grant"]) assert.match(text, new RegExp(want));
  assert.doesNotMatch(text, /idp-client-secret|user-tokens/);
});

test("inventory: an empty state is refused", () => {
  assert.throws(() => inventory({ values: { root_module: {} } }), /no Kuriko resources/);
});

type Obj = Record<string, unknown>;
const change = (address: string, actions: string[], before: Obj, after: Obj, after_unknown: Obj = {}) => ({ address, change: { actions, before, after, after_unknown } });

test("unlock plan: only protection and deletion policy may change", () => {
  assert.deepEqual(
    checkUnlockPlan({
      resource_changes: [
        change("a", ["update"], { name: "x", deletion_protection: true }, { name: "x", deletion_protection: false }),
        change("b", ["update"], { deletion_policy: "DELETE" }, { deletion_policy: "ABANDON" }),
        change("c", ["no-op"], {}, {}),
      ],
    }),
    [],
  );
});

test("unlock plan: drift, replacement or unknown values stop the destroy", () => {
  const problems = checkUnlockPlan({
    resource_changes: [
      change("svc", ["update"], { deletion_protection: true, image: "v1" }, { deletion_protection: false, image: "v2" }),
      change("db", ["delete", "create"], {}, {}),
      change("job", ["update"], { deletion_protection: true }, { deletion_protection: false }, { etag: true }),
    ],
  });
  assert.equal(problems.length, 3);
  assert.match(problems[0]!, /svc would also change image/);
  assert.match(problems[1]!, /db would be delete\/create/);
  assert.match(problems[2]!, /job would also change etag/);
});

test("finds the install: by folder or project ID, the current directory, or the only one there is", () => {
  const root = mkdtempSync(join(tmpdir(), "kuriko-cli-"));
  const installs = join(root, ".kuriko");
  const install = join(installs, "acme");
  mkdirSync(install, { recursive: true });
  const main = `variable "deletion_protection" {\n  type = bool\n}\nmodule "kuriko" {\n  deletion_protection = var.deletion_protection\n}\n`;
  writeFileSync(join(install, "main.tf"), main);
  const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
  assert.equal(findInstallDir(undefined, elsewhere, installs), install, "found from any directory");
  assert.equal(findInstallDir(undefined, install, installs), install);
  assert.equal(findInstallDir(".kuriko/acme", root, installs), install);
  assert.equal(findInstallDir("acme", elsewhere, installs), install, "by project ID");
  assert.throws(() => findInstallDir("nope", elsewhere, installs), /No Kuriko install at nope/);
  assert.ok(passesDeletionProtection(install));
  mkdirSync(join(installs, "other"));
  writeFileSync(join(installs, "other", "main.tf"), 'module "kuriko" {}\n');
  assert.throws(() => findInstallDir(undefined, elsewhere, installs), /Several installs/);
  assert.equal(passesDeletionProtection(join(installs, "other")), false);
  assert.throws(() => findInstallDir(undefined, elsewhere, mkdtempSync(join(tmpdir(), "empty-"))), /No Kuriko installs yet/);
});
