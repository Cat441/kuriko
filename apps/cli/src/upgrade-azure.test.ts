import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADDRESSES_MIN_FREE, ADDRESSES_TOP_UP, azureAddressCount, azureNames, dataSourceSecretsSetting, planDeletes, readDataSourceSecrets, renderAzureMain, withDataSourceSecrets, type Answers, type AzureAnswers,
} from "./config.ts";
import { ownVaultSecrets } from "./azure-secrets.ts";
import { writeAzureConfig } from "./install-azure.ts";
import { azureDirection } from "./upgrade-azure.ts";

const n = azureNames("acme");
const a: Answers & { azure: AzureAnswers } = {
  host: "azure",
  sso: "oidc",
  idp: { provider: "entra", issuer: "https://login.microsoftonline.com/00000000-0000-0000-0000-0000000000aa/v2.0", groupsClaim: "groups" },
  project: "acme",
  region: "uksouth",
  domain: "acme.com",
  adminEmail: "ops@acme.com",
  adminsGroup: "11111111-1111-1111-1111-111111111111",
  buildersGroup: "22222222-2222-2222-2222-222222222222",
  dbInstanceName: n.dbServer,
  idpClientId: "33333333-3333-3333-3333-333333333333",
  azure: { subscription: "00000000-0000-0000-0000-000000000001", tenant: "00000000-0000-0000-0000-0000000000aa", resourceGroup: n.resourceGroup, toolsResourceGroup: n.toolsResourceGroup, vault: n.vault, stateAccount: n.stateAccount, toolAddressCount: 200 },
};
const release = { registry: "registry.kuriko.dev", repository: "usekuriko", username: "kuriko" };
const change = (address: string, ...actions: string[]) => ({ address, change: { actions } });

test("a plan may forget the gateway's finished switch-off, remake a wait and drop a data source secret's grant, and delete nothing else", () => {
  const plan = {
    resource_changes: [
      change('module.kuriko.azapi_resource_action.gateway_deactivate_previous["kuriko-gateway--3b7ad280"]', "delete"),
      change("module.kuriko.time_sleep.gateway_settle", "delete", "create"),
      change("module.kuriko.time_sleep.grants", "create", "delete"),
      change("module.kuriko.azurerm_container_app.web", "update"),
      change('module.kuriko.azurerm_role_assignment.gateway_data_sources["/subscriptions/x/secrets/crm"]', "delete"),
    ],
  };
  assert.deepEqual(planDeletes(plan as never), []);
  const bad = [
    change('module.kuriko.azapi_resource_action.gateway_deactivate_previous["x"]', "delete", "create"),
    change("module.kuriko.azurerm_postgresql_flexible_server.kuriko", "delete", "create"),
    change("module.kuriko.azurerm_key_vault_secret.tool_pull", "delete"),
    change("module.other.time_sleep.gateway_settle", "delete"),
    change('module.kuriko.azurerm_role_assignment.gateway_data_sources["/subscriptions/x/secrets/crm"]', "delete", "create"),
    change("module.kuriko.azurerm_role_assignment.gateway_reads_vault", "delete"),
  ];
  assert.deepEqual(planDeletes({ resource_changes: bad } as never), bad.map((c) => c.address));
});

test("tool addresses: the count is raised to bring the free ones back up, and never lowered", () => {
  const pool = Array.from({ length: 200 }, (_, i) => `t-${i.toString(16).padStart(8, "0")}`);
  assert.equal(azureAddressCount(200, pool, new Set(pool.slice(0, 200 - ADDRESSES_MIN_FREE))), 200, "enough free");
  const taken = new Set(pool.slice(0, 150));
  assert.equal(azureAddressCount(200, pool, taken), 200 + ADDRESSES_TOP_UP - 50);
  assert.equal(azureAddressCount(200, pool, new Set(["t-ffffffff"])), 200, "a held address the gateway lacks isn't free, and doesn't lower it");
});

test("an Azure install only moves forward between releases; a test registry's names count as forward", () => {
  assert.equal(azureDirection("0.20.0", "0.20.0"), "same");
  assert.equal(azureDirection("0.20.0", "0.21.0"), "forward");
  assert.equal(azureDirection("0.21.0", "0.20.0"), "backward");
  assert.equal(azureDirection("test5", "test6"), "forward");
});

test("data_source_secrets is written from the answers, and read back from a main.tf edited by hand", () => {
  const list = [{ name: "hubspot-token" }, { name: "crm", keyVaultId: "/subscriptions/x/resourceGroups/y/providers/Microsoft.KeyVault/vaults/data" }, { name: "billing" }];
  const line = dataSourceSecretsSetting(list);
  assert.equal(line, 'data_source_secrets = [{ name = "billing" }, { name = "hubspot-token" }, { name = "crm", key_vault_id = "/subscriptions/x/resourceGroups/y/providers/Microsoft.KeyVault/vaults/data" }]');
  const main = renderAzureMain({ ...a, azure: { ...a.azure, dataSourceSecrets: list } }, "m", release);
  assert.ok(main.includes(`  ${line}\n}`));
  assert.deepEqual(readDataSourceSecrets(main)?.map((s) => s.name), ["billing", "hubspot-token", "crm"]);
  assert.deepEqual(readDataSourceSecrets(renderAzureMain(a, "m", release)), []);
  const byHand = 'module "kuriko" {\n  data_source_secrets = [\n    { name = "a" },  # CRM\n    { name = "b", key_vault_id = "/v" },\n  ]\n}\n';
  assert.deepEqual(readDataSourceSecrets(byHand), [{ name: "a" }, { name: "b", keyVaultId: "/v" }]);
  assert.equal(readDataSourceSecrets('module "kuriko" {\n  data_source_secrets = var.secrets\n}'), null);
  assert.equal(readDataSourceSecrets('  data_source_secrets = ["a"]'), null, "not the module's shape");
  const changed = withDataSourceSecrets(byHand, [{ name: "c" }]);
  assert.equal(changed, 'module "kuriko" {\n  data_source_secrets = [{ name = "c" }]\n}\n');
  assert.throws(() => withDataSourceSecrets('module "kuriko" {}', []), /no data_source_secrets/);
});

test("rewriting an install's folder keeps the secrets someone added to main.tf by hand", () => {
  const dir = mkdtempSync(join(tmpdir(), "kuriko-azure-"));
  writeFileSync(join(dir, "main.tf"), withDataSourceSecrets(renderAzureMain(a, "./.kuriko/module", release), [{ name: "hubspot-token" }]));
  const answers = structuredClone(a);
  writeAzureConfig(dir, answers, "0.21.0", release, "0.22.0");
  assert.deepEqual(answers.azure.dataSourceSecrets, [{ name: "hubspot-token" }]);
  assert.match(readFileSync(join(dir, "main.tf"), "utf8"), /data_source_secrets = \[\{ name = "hubspot-token" \}\]/);
  assert.match(readFileSync(join(dir, "terraform.tfvars"), "utf8"), /^kuriko_version = "0.21.0"\nmigrate_version = "0.22.0"$/m);
});

test("policy changes the list itself only when every secret is in Kuriko's own vault", () => {
  const vault = "https://acme-kuriko-kv.vault.azure.net";
  assert.deepEqual(ownVaultSecrets([`${vault}/secrets/crm`, "https://ACME-kuriko-kv.vault.azure.net/secrets/billing", `${vault}/secrets/crm`], vault), [{ name: "billing" }, { name: "crm" }]);
  assert.deepEqual(ownVaultSecrets([], vault), []);
  assert.equal(ownVaultSecrets([`${vault}/secrets/crm`, "https://data.vault.azure.net/secrets/key"], vault), null);
});
