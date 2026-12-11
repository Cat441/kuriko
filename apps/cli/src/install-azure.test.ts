import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { azureNames, azureVaultId, isAzureName, renderAzureMain, renderAzureTfvars, type Answers, type AzureAnswers } from "./config.ts";
import { tokenRealm } from "./gcp.ts";
import { signsInAt } from "./install-azure.ts";
import { readPolicyFile, renderPolicyFile } from "./policy.ts";
import { ANSWERS, loadAnswers } from "./steps.ts";

const read = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const SUB = "00000000-0000-0000-0000-000000000001";
const TENANT = "00000000-0000-0000-0000-0000000000aa";
const ADMINS = "11111111-1111-1111-1111-111111111111";
const BUILDERS = "22222222-2222-2222-2222-222222222222";
const n = azureNames("acme");
const a: Answers & { azure: AzureAnswers } = {
  host: "azure",
  sso: "oidc",
  idp: { provider: "entra", issuer: `https://login.microsoftonline.com/${TENANT}/v2.0`, groupsClaim: "groups" },
  project: "acme",
  region: "uksouth",
  domain: "acme.com",
  adminEmail: "ops@acme.com",
  adminsGroup: ADMINS,
  buildersGroup: BUILDERS,
  dbInstanceName: n.dbServer,
  idpClientId: "33333333-3333-3333-3333-333333333333",
  clients: ["claude-code"],
  azure: { subscription: SUB, tenant: TENANT, resourceGroup: n.resourceGroup, toolsResourceGroup: n.toolsResourceGroup, vault: n.vault, stateAccount: n.stateAccount, adminsName: "kuriko-admins", buildersName: "kuriko-builders", toolAddressCount: 200 },
};
const release = { registry: "registry.kuriko.dev", repository: "usekuriko", username: "kuriko", reportId: "a".repeat(64) };

test("an install's names fit Azure's rules, even from the longest short name", () => {
  for (const name of ["abc", "acme", "a1234567890"]) {
    const x = azureNames(name);
    assert.match(x.vault, /^[a-zA-Z](?!.*--)[a-zA-Z0-9-]{1,22}[a-zA-Z0-9]$/, x.vault);
    for (const s of [x.stateAccount, x.storage]) assert.match(s, /^[a-z0-9]{3,24}$/, s);
    for (const r of x.registries) assert.match(r, /^[a-zA-Z0-9]{5,50}$/, r);
    assert.match(x.dbServer, /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
  }
  for (const bad of ["ab", "Acme", "1acme", "acme-co", "a12345678901"]) assert.equal(isAzureName(bad), false, bad);
  assert.throws(() => azureNames("Acme"));
});

test("the names checked first are the ones the module makes by default", () => {
  const apps = read("infra/terraform/azure/apps.tf") + read("infra/terraform/azure/main.tf");
  assert.match(apps, /coalesce\(var\.images_registry_name, "\$\{var\.name\}kurikoimages"\)/);
  assert.match(apps, /coalesce\(var\.registry_name, "\$\{var\.name\}kuriko"\)/);
  assert.match(apps, /coalesce\(var\.storage_account_name, "\$\{var\.name\}kuriko"\)/);
  assert.match(apps, /coalesce\(var\.db_server_name, "\$\{var\.name\}-kuriko"\)/);
});

test("main.tf uses only settings the Azure module has, and holds no secrets", () => {
  const vars = read("infra/terraform/azure/variables.tf");
  const main = renderAzureMain(a, "./.kuriko/module", release);
  const block = /module "kuriko" \{([\s\S]*?)\n\}/.exec(main)![1]!;
  const names = [...block.matchAll(/^\s{2}([a-z_]+)\s*=/gm)].map((m) => m[1]!);
  assert.ok(names.length > 8);
  for (const name of names) if (name !== "source") assert.match(vars, new RegExp(`variable "${name}"`), `the module has no setting ${name}`);
  assert.match(main, /backend "azurerm" \{[\s\S]*storage_account_name = "acmekurikotf"[\s\S]*use_azuread_auth\s+= true/);
  assert.match(main, /^\s+key_vault_id\s+= "(.*)"$/m);
  assert.equal(/^\s+key_vault_id\s+= "(.*)"$/m.exec(main)![1], azureVaultId(a.azure));
  assert.match(main, /issuer\s+= "https:\/\/login\.microsoftonline\.com\/00000000-0000-0000-0000-0000000000aa\/v2\.0"/);
  assert.match(main, /variable "db_password" \{[\s\S]*?ephemeral = true/);
  assert.match(main, /report_id\s+= var\.release_report_id/);
  assert.doesNotMatch(main, /password\s*=\s*"/);
  assert.doesNotMatch(renderAzureMain(a, "m", { ...release, reportId: undefined } as never), /release_report_id/);
});

test("tfvars: the version, the sign-in app, and migrate_version only while upgrading", () => {
  assert.equal(renderAzureTfvars(a, "0.20.0", release), `kuriko_version = "0.20.0"\nidp_client_id  = "${a.idpClientId}"\nrelease_report_id = "${"a".repeat(64)}"\n`);
  assert.match(renderAzureTfvars(a, "0.20.0", {}, "0.21.0"), /^migrate_version = "0.21.0"$/m);
});

test("an Azure install's policy.yaml names Entra groups by object ID and keeps credentials in Key Vault", () => {
  const text = renderPolicyFile(a);
  assert.match(text, new RegExp(`^  ${ADMINS}: Admin\\s+# kuriko-admins$`, "m"));
  assert.match(text, new RegExp(`^  ${BUILDERS}: Builder\\s+# kuriko-builders$`, "m"));
  assert.doesNotMatch(text, /Secret Manager|bigquery/i);
  assert.match(text, /Key Vault/);
  const p = readPolicyFile(text, `https://${a.azure.vault}.vault.azure.net`);
  assert.deepEqual(p.roles.map((r) => [r.group, r.role]), [[ADMINS, "Admin"], [BUILDERS, "Builder"]]);
  assert.deepEqual(p.clients, ["claude-code"]);
});

test("an Azure install's answers are checked, and only the commands that work there accept it", () => {
  const dir = mkdtempSync(join(tmpdir(), "kuriko-azure-"));
  writeFileSync(join(dir, ANSWERS), JSON.stringify(a));
  assert.throws(() => loadAnswers(dir), /acme is in Azure, where this command doesn't work yet/);
  assert.equal(loadAnswers(dir, { azure: true }).azure?.vault, "acme-kuriko-kv");
  writeFileSync(join(dir, ANSWERS), JSON.stringify({ ...a, azure: { ...a.azure, resourceGroup: "a/b" } }));
  assert.throws(() => loadAnswers(dir, { azure: true }), /doesn't describe an Azure install/);
});

test("the registry's pull tokens come from where it says, on its own host only", async () => {
  const answering = (header: string | null) => (async () => new Response(null, { status: 401, headers: header ? { "www-authenticate": header } : {} })) as unknown as typeof fetch;
  assert.equal(await tokenRealm("registry.kuriko.dev", answering('Bearer realm="https://registry.kuriko.dev/token",service="registry.kuriko.dev"')), "https://registry.kuriko.dev/token");
  assert.equal(await tokenRealm("acme.azurecr.io", answering('Bearer realm="https://acme.azurecr.io/oauth2/token",service="acme.azurecr.io"')), "https://acme.azurecr.io/oauth2/token");
  assert.equal(await tokenRealm("acme.azurecr.io", answering('Bearer realm="https://evil.example/token"')), "https://acme.azurecr.io/token", "never another host");
  assert.equal(await tokenRealm("acme.azurecr.io", answering(null)), "https://acme.azurecr.io/token");
});

test("a guest in the tenant isn't one of its people, though their sign-in name ends in its domain", () => {
  assert.equal(signsInAt({ upn: "ops@acme.com", mail: "ops@acme.com" }, "acme.com"), true);
  assert.equal(signsInAt({ upn: "ops@acme.com", mail: null }, "ACME.com"), true);
  assert.equal(signsInAt({ upn: "ana_gmail.com#EXT#@acme.com", mail: null }, "acme.com"), false);
  assert.equal(signsInAt({ upn: "ops@other.com", mail: "ops@other.com" }, "acme.com"), false);
});

test("an Azure install's folder is known by its state backend, and read for the install list", async () => {
  const { installStatus, isAzureInstall, readConfig } = await import("./installs.ts");
  const dir = mkdtempSync(join(tmpdir(), "kuriko-azure-"));
  writeFileSync(join(dir, "main.tf"), renderAzureMain(a, "./.kuriko/module", release));
  assert.equal(isAzureInstall(dir), true);
  assert.deepEqual(readConfig(dir), { project: "acme", region: "uksouth" });
  assert.equal(installStatus(["module.kuriko.azurerm_container_app.web", "module.kuriko.azurerm_container_app.gateway"]), "installed");
  assert.equal(installStatus(["module.kuriko.azurerm_container_app.web"]), "partial");
  const gcp = mkdtempSync(join(tmpdir(), "kuriko-gcp-"));
  writeFileSync(join(gcp, "main.tf"), 'terraform {\n  backend "gcs" {}\n}\nmodule "kuriko" {\n  project_id = "acme-kuriko"\n  region = "europe-west2"\n}\n');
  assert.equal(isAzureInstall(gcp), false);
});
