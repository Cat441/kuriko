import { AzureKeys } from "./keys.ts";
import { AzureSecrets } from "./secrets.ts";
import { tokenSource, type TokenSource } from "./token.ts";
import { createVaultCall, vaultOrigin } from "./vault.ts";

export { ARM, CONTAINER_APPS_API, containerAppsApi, type ArmApi } from "./arm.ts";
export { AzureBuilder, type AzureBuilderConfig } from "./builder.ts";
export { InvokeSigner } from "./invoke.ts";
export { appName, AzureRuntime, type AzureRuntimeConfig } from "./runtime.ts";
export { AzureKeys } from "./keys.ts";
export { AzureSecrets } from "./secrets.ts";
export { tokenSource, type AzRunner, type TokenSource } from "./token.ts";
export { KEY_VAULT_API, KEY_VAULT_RESOURCE, vaultOrigin } from "./vault.ts";
export { AzureApiError } from "./http.ts";

export interface KeyVaultConfig {
  /** Kuriko's own vault (https://<name>.vault.azure.net): its own secrets, and the key below. */
  vault: string;
  /** The RSA key in that vault that wraps the data keys sealing people's tokens. */
  key: string;
  /** Other vaults that hold data sources' secrets (Terraform's data_source_secrets). Refs elsewhere are refused. */
  dataSourceVaults?: readonly string[];
  /** For tests: where tokens come from (default: managed identity, else az), and how Key Vault is reached. */
  token?: TokenSource;
  fetch?: typeof fetch;
}

/**
 * Secrets and keys from Key Vault. With AzureBuilder, that's all but the runtime and tool addresses,
 * which come next on feature/azure; until then this isn't a CloudAdapter and the gateway can't run on Azure.
 */
export function createKeyVault(cfg: KeyVaultConfig) {
  const vaults = [vaultOrigin(cfg.vault), ...(cfg.dataSourceVaults ?? []).map(vaultOrigin)];
  const call = createVaultCall(cfg.token ?? tokenSource(process.env), vaults, cfg.fetch);
  return { secrets: new AzureSecrets(call, cfg.vault, vaults), keys: new AzureKeys(call, cfg.vault, cfg.key) };
}
