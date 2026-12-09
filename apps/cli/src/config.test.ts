import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ADDRESSES_MIN_FREE, ADDRESSES_TOP_UP, APIS, MOVED_TARGETS, SERVICE_ACCOUNTS, ownerSecretsPlan, gatewayDatabaseUrl, ownerDatabaseUrl, passwordInUrl, terraformNewEnough, topUpAddressTags, matchGroups, suggestGroups, stillPropagating, freeInstanceName, instanceNameTaken, isClientId, isProjectId, nextInstanceName, planChanges, planDeletes, renderImports, renderMain, renderTfvars, urls, type Answers,
} from "./config.ts";

const a: Answers = {
  project: "acme-kuriko",
  region: "europe-west2",
  domain: "acme.com",
  adminEmail: "ops@acme.com",
  adminsGroup: "kuriko-admins@acme.com",
  buildersGroup: "kuriko-builders@acme.com",
  dbInstanceName: "kuriko-1",
  idpClientId: "123-abc.apps.googleusercontent.com",
};

test("database names: the first free one, and the next after a refusal", () => {
  assert.equal(freeInstanceName([]), "kuriko");
  assert.equal(freeInstanceName(["kuriko", "kuriko-1", "other"]), "kuriko-2");
  assert.equal(nextInstanceName("kuriko"), "kuriko-1");
  assert.equal(nextInstanceName("kuriko-9"), "kuriko-10");
});

test("recognises Cloud SQL refusing a name, and nothing else", () => {
  assert.ok(instanceNameTaken(`Error: Error, failed to create instance kuriko: googleapi: Error 409: The Cloud SQL instance already exists. When you delete an instance, you can't reuse the name of the deleted instance until one week from the deletion date., instanceAlreadyExists`));
  assert.ok(instanceNameTaken(`with module.kuriko.google_sql_database_instance.kuriko,\n ... Error 409: instanceAlreadyExists`));
  assert.equal(instanceNameTaken(`Error creating Service: googleapi: Error 409: Resource 'kuriko-web' already exists.`), false);
  assert.equal(instanceNameTaken(`google_sql_database_instance.kuriko: Error 403: billing not enabled`), false);
  // Each way Cloud SQL says it, on its own (one message can carry several, hiding a missing one).
  for (const said of ["instanceAlreadyExists", "The Cloud SQL instance already exists.", "you can't reuse the name of the deleted instance"])
    assert.equal(instanceNameTaken(`Error, failed to create instance kuriko: googleapi: Error 409: ${said}`), true, said);
});

test("validation", () => {
  assert.ok(isProjectId("kuriko-4821"));
  for (const bad of ["Kuriko", "kuri", "4kuriko", "kuriko-", "a".repeat(31)]) assert.equal(isProjectId(bad), false, bad);
  assert.ok(isClientId("649747198204-fo5mvkhmso6k904af8309d9rc2bht2r2.apps.googleusercontent.com"));
  assert.equal(isClientId("GOCSPX-not-an-id"), false);
});

test("URLs follow from the project number and region", () => {
  const u = urls(a, "42");
  assert.equal(u.web, "https://kuriko-web-42.europe-west2.run.app");
  assert.equal(u.redirect, "https://kuriko-web-42.europe-west2.run.app/api/auth/sso/callback/idp");
  assert.equal(u.mcp, "https://kuriko-gateway-42.europe-west2.run.app/mcp");
  assert.equal(u.webServiceAccount, "kuriko-web@acme-kuriko.iam.gserviceaccount.com");
});

test("rendered config: no secrets, passes deletion protection, pins the database name via vars", () => {
  const main = renderMain(a, "../../infra/terraform/gcp", "acme-kuriko-tfstate");
  assert.match(main, /bucket = "acme-kuriko-tfstate"/);
  assert.match(main, /source\s+= "..\/..\/infra\/terraform\/gcp"/);
  assert.match(main, /deletion_protection = var\.deletion_protection/);
  assert.match(main, /db_instance_name\s+= var\.db_instance_name/);
  assert.match(main, /domain\s+= "acme.com"/);
  assert.match(main, /web\s+= "\$\{local\.repo\}\/web:\$\{var\.version_tag\}"/);
  // No secret value anywhere: the database password is only ever a reference to its ephemeral variable.
  assert.doesNotMatch(main, /(secret|password)\w*\s*=\s*"/i);
  assert.match(main, /db_password\s+= var\.db_password\n/);
  const vars = renderTfvars(a, "abc1234");
  assert.doesNotMatch(vars, /password|secret/i);
  assert.match(vars, /version_tag\s+= "abc1234"/);
  assert.match(vars, /db_instance_name = "kuriko-1"/);
});

test("adopting a leftover KMS key", () => {
  const both = renderImports(a, { ring: true, key: true });
  assert.match(both, /to = module\.kuriko\.google_kms_key_ring\.kuriko\n  id = "projects\/acme-kuriko\/locations\/europe-west2\/keyRings\/kuriko"/);
  assert.match(both, /cryptoKeys\/user-tokens"/);
  assert.doesNotMatch(renderImports(a, { ring: true, key: false }), /crypto_key/);
  assert.match(renderImports(a, { sqlInstance: "kuriko-1" }), /to = module\.kuriko\.google_sql_database_instance\.kuriko\n  id = "projects\/acme-kuriko\/instances\/kuriko-1"/);
});

test("adopting an earlier install's service accounts: one import each, and the names match the module's", () => {
  const out = renderImports(a, { accounts: ["tools", "gateway"] });
  assert.match(out, /to = module\.kuriko\.google_service_account\.tools\n  id = "projects\/acme-kuriko\/serviceAccounts\/kuriko-tools@acme-kuriko\.iam\.gserviceaccount\.com"/);
  assert.match(out, /google_service_account\.gateway\n  id = "projects\/acme-kuriko\/serviceAccounts\/kuriko-gateway@/);
  assert.doesNotMatch(out, /google_service_account\.web/);
  const module = readFileSync(new URL("../../../infra/terraform/gcp/main.tf", import.meta.url), "utf8");
  const declared = Object.fromEntries([...module.matchAll(/resource "google_service_account" "(\w+)" \{\n\s+account_id\s+= "([^"]+)"/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(declared, SERVICE_ACCOUNTS);
});

test("plans: deletes and replacements are caught", () => {
  const plan = {
    resource_changes: [
      { address: "module.kuriko.google_sql_database_instance.kuriko", type: "x", change: { actions: ["create"] } },
      { address: "module.kuriko.google_cloud_run_v2_service.web", type: "x", change: { actions: ["update"] } },
      { address: "module.kuriko.data.google_project.this", type: "x", change: { actions: ["read"] } },
      { address: "module.kuriko.google_kms_key_ring.kuriko", type: "x", change: { actions: ["no-op"] } },
    ],
  };
  assert.deepEqual(planDeletes(plan), []);
  assert.deepEqual(planChanges(plan), [
    { address: "google_sql_database_instance.kuriko", action: "create" },
    { address: "google_cloud_run_v2_service.web", action: "update" },
  ]);
  assert.deepEqual(planChanges({ resource_changes: [{ address: "module.kuriko.x.y", type: "x", change: { actions: ["delete", "create"] } }] }), [{ address: "x.y", action: "replace" }]);
  assert.deepEqual(planDeletes({ resource_changes: [{ address: "db", type: "x", change: { actions: ["delete", "create"] } }] }), ["db"]);
});

test("waits out a new project's permissions settling, and nothing else", () => {
  assert.ok(stillPropagating(`"permission": "artifactregistry.repositories.create",\n "reason": "IAM_PERMISSION_DENIED"`));
  assert.ok(stillPropagating(`Error 403: Cloud Run Admin API has not been used in project 157270805870 before or it is disabled.`));
  assert.ok(stillPropagating(`"reason": "SERVICE_DISABLED"`));
  assert.equal(stillPropagating(`Error 409: instanceAlreadyExists`), false);
  assert.equal(stillPropagating(`Error: Invalid value for variable`), false);
  for (const said of ["Error 403: Cloud Run Admin API has not been used in project 1 before", "Error 403: Cloud Run Admin API it is disabled", "Error 403: API run.googleapis.com not enabled", "Error 403: Permission 'run.services.create' denied on resource"])
    assert.equal(stillPropagating(said), true, said);
  // A plain refusal is the admin's to fix, not Google's to settle: waiting it out would hang for minutes.
  for (const refused of ["Error 403: Permission denied on resource project acme-kuriko", "Error 403: The caller does not have permission", "Error 403: Forbidden"])
    assert.equal(stillPropagating(refused), false, refused);
});

test("existing groups are suggested for each role by name, best match first", () => {
  const groups = [
    { email: "all@acme.com", name: "Everyone" },
    { email: "engineering@acme.com", name: "Engineering" },
    { email: "finance@acme.com", name: "Finance" },
    { email: "it-support@acme.com", name: "IT support" },
    { email: "platform-team@acme.com", name: "Platform" },
    { email: "split@acme.com", name: "Splitting hairs" }, // "it" only inside a word: not a match
  ];
  assert.deepEqual(suggestGroups(groups, "admins").map((g) => g.email), ["platform-team@acme.com", "it-support@acme.com"]);
  assert.deepEqual(suggestGroups(groups, "builders").map((g) => g.email), ["engineering@acme.com"]);
  assert.deepEqual(matchGroups(groups, "FIN").map((g) => g.email), ["finance@acme.com"]);
});

test("upgrades may drop retired grants (only taking access away); any other delete still stops them", () => {
  const plan = (address: string, actions: string[]) => ({ resource_changes: [{ address, type: "x", change: { actions } }] });
  assert.deepEqual(planDeletes(plan("module.kuriko.google_project_iam_member.gateway_connector_secrets", ["delete"])), []);
  assert.deepEqual(planDeletes(plan("module.kuriko.google_project_iam_member.gateway_connector_secrets", ["delete", "create"])), ["module.kuriko.google_project_iam_member.gateway_connector_secrets"]);
  assert.deepEqual(planDeletes(plan("module.kuriko.google_sql_database_instance.kuriko", ["delete"])), ["module.kuriko.google_sql_database_instance.kuriko"]);
  // The gateway's project-wide Cloud Run role, now granted on tool services only.
  assert.deepEqual(planDeletes(plan("module.kuriko.google_project_iam_member.gateway_run", ["delete"])), []);
  // The gateway's read of the owner's database URL, now that it has its own role.
  assert.deepEqual(planDeletes(plan('module.kuriko.google_secret_manager_secret_iam_member.database_url["gateway"]', ["delete"])), []);
  assert.deepEqual(planDeletes(plan('module.kuriko.google_secret_manager_secret_iam_member.web_database_url["web"]', ["delete"])), ['module.kuriko.google_secret_manager_secret_iam_member.web_database_url["web"]']);
});

test("the gateway signs in to the database as its own role, never the owner, and the URL isn't in state", () => {
  const module = readFileSync(new URL("../../../infra/terraform/gcp/main.tf", import.meta.url), "utf8");
  const block = (kind: string, name: string) => module.split(/\n(?=(?:resource|data) ")/).find((b) => b.startsWith(`${kind} "${name}"`)) ?? "";
  const gateway = block('resource "google_cloud_run_v2_service"', "gateway");
  assert.match(gateway, /name = "DATABASE_URL"\s+value_source \{\s+secret_key_ref \{\s+secret\s+= data\.google_secret_manager_secret\.gateway_database_url\.secret_id/);
  assert.doesNotMatch(gateway, /google_secret_manager_secret\.database_url/, "nothing of the owner's URL");
  // Only the migrate job, as its own account, reads the owner's URL.
  assert.match(block('resource "google_secret_manager_secret_iam_member"', "migrate_database_url"), /member\s+= google_service_account\.migrate\.member/);
  assert.equal(block('resource "google_secret_manager_secret_iam_member"', "database_url"), "", "the old for_each is gone; its web and gateway entries go at the switch");
  // An upgrade applies the migrate job and what it depends on first, while the old services still run:
  // nothing it depends on may take away their read of the owner's URL.
  const job = block('resource "google_cloud_run_v2_job"', "migrate");
  assert.match(job, /google_secret_manager_secret_iam_member\.migrate_database_url,/);
  assert.doesNotMatch(job, /google_secret_manager_secret_iam_member\.database_url,/);
  // Installs upgraded by the first canary keep their grant, moved rather than removed and added again.
  assert.match(module, /moved \{\s+from = google_secret_manager_secret_iam_member\.database_url\["migrate"\]\s+to\s+= google_secret_manager_secret_iam_member\.migrate_database_url\s+\}/);
  // The gateway's URL is made outside Terraform: a data source, with no version Terraform writes.
  assert.match(module, /data "google_secret_manager_secret" "gateway_database_url"/);
  assert.doesNotMatch(module, /resource "google_secret_manager_secret_version" "gateway_database_url"/);
  // The migrate job sets the role's password from it; the web service never gets it.
  assert.match(block('resource "google_cloud_run_v2_job"', "migrate"), /KURIKO_GATEWAY_DATABASE_URL/);
  assert.doesNotMatch(block('resource "google_cloud_run_v2_service"', "web"), /KURIKO_GATEWAY_DATABASE_URL/);
});

test("the gateway's Cloud Run access is exactly what running tools needs: no jobs, no deletes", () => {
  const module = readFileSync(new URL("../../../infra/terraform/gcp/main.tf", import.meta.url), "utf8");
  const blocks = module.split(/\n(?=resource ")/);
  // No predefined Cloud Run role for anyone in the module: only the custom one below.
  assert.deepEqual(blocks.filter((b) => /role\s+= "roles\/run\./.test(b)), []);
  const role = blocks.find((b) => b.startsWith('resource "google_project_iam_custom_role" "gateway_tool_runner"')) ?? "";
  const permissions = [...role.matchAll(/"(run\.[a-z.]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(permissions, ["run.operations.get", "run.revisions.get", "run.revisions.list", "run.routes.invoke", "run.services.create", "run.services.get", "run.services.update"]);
  assert.ok(!permissions.some((p) => /^run\.jobs\.|\.delete$|IamPolicy/.test(p!)), "never the migrate job, never deleting, never changing who may do what");
  assert.match(blocks.find((b) => b.startsWith('resource "google_project_iam_member" "gateway_tool_runner"')) ?? "", /role\s+= google_project_iam_custom_role\.gateway_tool_runner\.name\n\s+member\s+= google_service_account\.gateway\.member/);
  // Upgrades may drop both earlier grants.
  const plan = (address: string) => ({ resource_changes: [{ address, type: "x", change: { actions: ["delete"] } }] });
  for (const old of ["gateway_run", "gateway_runs_tools"]) assert.deepEqual(planDeletes(plan(`module.kuriko.google_project_iam_member.${old}`)), [], old);
});

test("the migrate job's one Cloud Run permission is reading its own runs, on itself", () => {
  const module = readFileSync(new URL("../../../infra/terraform/gcp/main.tf", import.meta.url), "utf8");
  const block = (start: string) => module.split(/\n(?=resource ")/).find((b) => b.startsWith(start)) ?? "";
  assert.match(block('resource "google_project_iam_custom_role" "run_reader"'), /permissions = \["run\.executions\.get"\]/);
  const grant = block('resource "google_cloud_run_v2_job_iam_member" "migrate_reads_own_runs"');
  assert.match(grant, /name\s+= google_cloud_run_v2_job\.migrate\.name/);
  assert.match(grant, /member\s+= google_service_account\.migrate\.member/);
  assert.equal(module.match(/google_project_iam_custom_role\.run_reader\./g)!.length, 1, "bound nowhere else");
});

test("the tool address pool keeps enough free, and never loses a tag", () => {
  let n = 0;
  const next = () => `t-${(n++).toString(16).padStart(8, "0")}`;
  // A new install: a full pool.
  const fresh = topUpAddressTags([], new Set(), next);
  assert.equal(fresh.length, ADDRESSES_TOP_UP);
  assert.equal(new Set(fresh).size, fresh.length, "no tag twice");
  // Plenty free: nothing changes.
  assert.deepEqual(topUpAddressTags(fresh, new Set(fresh.slice(0, 10)), next), fresh);
  // Too few free: topped back up, and every tag already there is kept, in order.
  const taken = new Set(fresh.slice(0, ADDRESSES_TOP_UP - ADDRESSES_MIN_FREE + 1));
  const more = topUpAddressTags(fresh, taken, next);
  assert.deepEqual(more.slice(0, fresh.length), fresh);
  assert.equal(more.filter((t) => !taken.has(t)).length, ADDRESSES_TOP_UP);
  // A tag a tool holds is never made again, even if it isn't in the pool.
  let once = 0;
  const repeats = () => (once++ < 3 ? "t-0000abcd" : next());
  assert.ok(!topUpAddressTags([], new Set(["t-0000abcd"]), repeats).includes("t-0000abcd"));
});

test("main.tf lists the install's tool addresses", () => {
  const main = renderMain({ ...a, toolAddressTags: ["t-00000001", "t-00000002"] }, "../../infra/terraform/gcp", "acme-kuriko-tfstate");
  assert.match(main, /tool_address_tags = \["t-00000001", "t-00000002"\]/);
});

test("the gateway's database URL: its own role, through Cloud Run's Cloud SQL socket", () => {
  const pw = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(
    gatewayDatabaseUrl({ project: "kuriko-3389", region: "europe-west2", dbInstanceName: "kuriko-db" }, pw),
    `postgres://kuriko_gateway:${pw}@/kuriko?host=/cloudsql/kuriko-3389:europe-west2:kuriko-db`,
  );
  assert.throws(() => gatewayDatabaseUrl({ project: "p", region: "r", dbInstanceName: "d" }, "short"), /32\+/);
  assert.throws(() => gatewayDatabaseUrl({ project: "p", region: "r", dbInstanceName: "d" }, `${pw}@evil`), /32\+/);
});

test("Terraform must be new enough for write-only attributes", () => {
  for (const v of ["1.11.0", "1.11.4", "1.17.1", "v1.12.0", "2.0.0", "1.11.0-rc1"]) assert.ok(terraformNewEnough(v), v);
  for (const v of ["1.10.5", "1.6.0", "0.15.5"]) assert.equal(terraformNewEnough(v), false, v);
});

test("Kuriko's own secrets never pass through Terraform state", () => {
  const module = readFileSync(new URL("../../../infra/terraform/gcp/main.tf", import.meta.url), "utf8");
  // Nothing in the module makes a secret value: no generated passwords, no secret versions.
  assert.doesNotMatch(module, /^resource "random_password"/m);
  assert.doesNotMatch(module, /^resource "google_secret_manager_secret_version"/m);
  for (const s of ["database_url", "auth_secret"]) assert.match(module, new RegExp(`^data "google_secret_manager_secret" "${s}"`, "m"));
  // The database user's password is write-only, and installs from before forget, not destroy, the old pieces.
  assert.match(module, /password_wo\s+= var\.db_password/);
  assert.doesNotMatch(module, /^\s+password\s+=/m);
  for (const r of ["random_password.db", "random_password.auth_secret", "google_secret_manager_secret_version.database_url", "google_secret_manager_secret_version.auth_secret"])
    assert.match(module, new RegExp(`removed \\{\\s+from = ${r.replace(".", "\\.")}\\s+lifecycle \\{ destroy = false \\}`), r);
  // The rendered install config passes the password through as ephemeral, and holds no value.
  const main = renderMain({ ...a, dbPasswordVersion: 2 }, "../module", "b");
  assert.match(main, /variable "db_password" \{[^}]*ephemeral = true/);
  assert.match(main, /db_password_version = 2/);
  assert.doesNotMatch(main, /postgres:\/\//);
});

test("the owner's database URL is made by the CLI and its password read back from it", () => {
  const pw = "0123456789abcdef0123456789abcdef01234567";
  const url = ownerDatabaseUrl({ project: "p", region: "europe-west2", dbInstanceName: "kuriko-db" }, pw);
  assert.equal(url, `postgres://kuriko:${pw}@/kuriko?host=/cloudsql/p:europe-west2:kuriko-db`);
  assert.equal(passwordInUrl(`${url}\n`), pw);
  assert.throws(() => passwordInUrl("not a url"), /isn't one Kuriko made/);
});

test("kuriko-web signs in as its own role; only the migrate job, as kuriko-migrate, is the database owner", () => {
  const module = readFileSync(new URL("../../../infra/terraform/gcp/main.tf", import.meta.url), "utf8");
  const block = (kind: string, name: string) => module.split(/\n(?=(?:resource|data|locals) )/).find((b) => b.startsWith(`${kind} "${name}"`)) ?? "";
  const locals = module.split(/\n(?=(?:resource|data|locals) )/).find((b) => b.startsWith("locals {") && b.includes("web_secrets")) ?? "";
  assert.match(locals, /DATABASE_URL\s+= data\.google_secret_manager_secret\.web_database_url\.secret_id/);
  const job = block('resource "google_cloud_run_v2_job"', "migrate");
  assert.match(job, /service_account = google_service_account\.migrate\.email/);
  assert.match(job, /merge\(local\.web_secrets, \{ DATABASE_URL = data\.google_secret_manager_secret\.database_url\.secret_id \}\)/);
  assert.match(job, /KURIKO_WEB_DATABASE_URL/);
  assert.match(block('resource "google_cloud_run_v2_service"', "web"), /service_account = google_service_account\.web\.email/);
  // Who reads each app's URL: the app, and the migrate job that sets its password. Never each other.
  assert.match(block('resource "google_secret_manager_secret_iam_member"', "web_database_url"), /for_each\s+= \{ web = google_service_account\.web\.member, migrate = google_service_account\.migrate\.member \}/);
  assert.match(block('resource "google_secret_manager_secret_iam_member"', "gateway_database_url"), /for_each\s+= \{ gateway = google_service_account\.gateway\.member, migrate = google_service_account\.migrate\.member \}/);
  // Upgrades may drop kuriko-web's old read of the owner's URL.
  const plan = (address: string) => ({ resource_changes: [{ address, type: "x", change: { actions: ["delete"] } }] });
  assert.deepEqual(planDeletes(plan('module.kuriko.google_secret_manager_secret_iam_member.database_url["web"]')), []);
  assert.deepEqual(planDeletes(plan('module.kuriko.google_secret_manager_secret_iam_member.gateway_database_url["web"]')), []);
});

test("tools' servers can't send data out: their network has no way to the internet", () => {
  const module = readFileSync(new URL("../../../infra/terraform/gcp/main.tf", import.meta.url), "utf8");
  const block = (kind: string, name: string) => module.split(/\n(?=(?:resource|data|locals) )/).find((b) => b.startsWith(`${kind} "${name}"`)) ?? "";
  // Nothing that would give the network a way out.
  assert.doesNotMatch(module, /resource "google_compute_router(_nat)?"/);
  assert.doesNotMatch(module, /resource "google_compute_route"/);
  assert.match(block('resource "google_compute_subnetwork"', "tools"), /private_ip_google_access = false/);
  const fw = block('resource "google_compute_firewall"', "tools_no_egress");
  assert.match(fw, /direction\s+= "EGRESS"/);
  assert.match(fw, /destination_ranges = \["0\.0\.0\.0\/0"\]/);
  assert.match(fw, /deny \{\s+protocol = "all"\s+\}/);
  // The gateway is told which subnet every tool's traffic must take, and may use only that one.
  assert.match(block('resource "google_cloud_run_v2_service"', "gateway"), /KURIKO_GCP_TOOLS_SUBNETWORK\s+= google_compute_subnetwork\.tools\.id/);
  assert.match(block('resource "google_compute_subnetwork_iam_member"', "gateway_uses_tools_subnet"), /subnetwork = google_compute_subnetwork\.tools\.name/);
  assert.ok(APIS.includes("compute.googleapis.com"));
  // Nor resolve names (a slow way out, through Google's resolver): every lookup goes to an address
  // nobody answers at, the subnet's reserved second-to-last.
  const dns = block('resource "google_dns_policy"', "tools_no_dns");
  assert.match(dns, /ipv4_address\s+= cidrhost\(google_compute_subnetwork\.tools\.ip_cidr_range, -2\)/);
  assert.match(dns, /forwarding_path = "private"/);
  assert.match(dns, /network_url = google_compute_network\.tools\.id/);
  assert.match(dns, /enable_inbound_forwarding = false/);
  assert.ok(APIS.includes("dns.googleapis.com"));
});

test("Kuriko's own secrets: made fresh, read back, or rotated around the switch, and a stopped run carries on", () => {
  // A new install: nothing stored yet.
  assert.deepEqual(ownerSecretsPlan({ dbUrlVersions: 0, authVersions: 0 }), { kind: "fresh" });
  // An install from before 0.12: Terraform made both, so they're rotated (the auth secret before the switch).
  assert.deepEqual(ownerSecretsPlan({ dbUrlVersions: 1, authVersions: 1 }), { kind: "rotate", storeAuth: true });
  // Stopped after the new auth secret was stored: don't make another.
  assert.deepEqual(ownerSecretsPlan({ dbPasswordVersion: 1, secretsRotated: false, dbUrlVersions: 1, authVersions: 2 }), { kind: "rotate", storeAuth: false });
  // Stopped after the new database URL was stored but before the password moved: still rotating.
  assert.deepEqual(ownerSecretsPlan({ dbPasswordVersion: 2, secretsRotated: false, dbUrlVersions: 2, authVersions: 2 }), { kind: "rotate", storeAuth: false });
  // Done; and done but with old versions left (cleaned up on this run).
  assert.deepEqual(ownerSecretsPlan({ dbPasswordVersion: 2, secretsRotated: true, dbUrlVersions: 1, authVersions: 1 }), { kind: "read", cleanup: false });
  assert.deepEqual(ownerSecretsPlan({ dbPasswordVersion: 2, secretsRotated: true, dbUrlVersions: 2, authVersions: 1 }), { kind: "read", cleanup: true });
  // Upgraded by 0.12.0-canary.1, which rotated both at once and never set secretsRotated: done.
  assert.deepEqual(ownerSecretsPlan({ dbPasswordVersion: 1, dbUrlVersions: 1, authVersions: 1 }), { kind: "read", cleanup: false });
});

test("an upgrade's targeted migrate step covers every moved resource (Terraform refuses a plan otherwise)", () => {
  const module = readFileSync(new URL("../../../infra/terraform/gcp/main.tf", import.meta.url), "utf8");
  const moves = [...module.matchAll(/moved \{\s+from = (\S+)\s+to\s+= (\S+)\s+\}/g)].flatMap((m) => [m[1], m[2]]).map((a) => `module.kuriko.${a}`);
  assert.ok(moves.length >= 2, "the module has moved blocks");
  assert.deepEqual([...moves].sort(), [...MOVED_TARGETS].sort());
  // Never a whole resource whose other instances would go early (the old services' reads).
  assert.ok(!MOVED_TARGETS.includes("module.kuriko.google_secret_manager_secret_iam_member.database_url"));
});

test("kuriko-web is told its own version (the web image's tag), for the admin pages", () => {
  const module = readFileSync(new URL("../../../infra/terraform/gcp/main.tf", import.meta.url), "utf8");
  assert.match(module, /KURIKO_VERSION\s+= reverse\(split\(":", var\.images\.web\)\)\[0\]/);
});
