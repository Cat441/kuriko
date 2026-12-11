import { setting, type CloudAdapter, type Env } from "@kuriko/adapter-core";
import { AzureAddresses } from "./addresses.ts";
import { containerAppsApi } from "./arm.ts";
import { AzureBuilder } from "./builder.ts";
import { InvokeSigner } from "./invoke.ts";
import { AzureKeys } from "./keys.ts";
import { AzureRuntime } from "./runtime.ts";
import { AzureSecrets } from "./secrets.ts";
import { tokenSource, type TokenSource } from "./token.ts";
import { createVaultCall, vaultOrigin } from "./vault.ts";

export { AzureAddresses } from "./addresses.ts";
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

/** Secrets and keys from Key Vault. */
export function createKeyVault(cfg: KeyVaultConfig) {
  const vaults = [vaultOrigin(cfg.vault), ...(cfg.dataSourceVaults ?? []).map(vaultOrigin)];
  const call = createVaultCall(cfg.token ?? tokenSource(process.env), vaults, cfg.fetch);
  return { secrets: new AzureSecrets(call, cfg.vault, vaults), keys: new AzureKeys(call, cfg.vault, cfg.key) };
}

export interface AzureAdapterConfig extends KeyVaultConfig {
  subscription: string;
  /** The resource group Kuriko's tools live in: their apps, their registry, their sources. */
  resourceGroup: string;
  location: string;
  /** The tools' own Container Apps environment (internal: no public address). */
  toolsEnvironment: string;
  /** The gateway's subnet (CIDR): the only addresses a tool's app accepts requests from. */
  gatewaySubnet: string;
  /** The registry (its name, not its address) that holds tools' images, and only those. */
  registry: string;
  /** Where uploaded sources go. */
  storageAccount: string;
  sourcesContainer: string;
  /** The EC P-256 key in Kuriko's vault that signs the gateway's calls to tools (the doorman checks them). */
  invokeKey: string;
  /** The secret in Kuriko's vault holding the registry's pull-only token, as JSON {"username","password"}. */
  pullSecret: string;
  /** Kuriko's doorman image, in the tools' registry. */
  doormanImage: string;
  /** Labels on the gateway's own app, one per tool's address (Terraform's tool_address_tags). */
  toolAddressTags?: readonly string[];
  /** Newest revisions per tool that keep a preview, besides the live one (default PREVIEWS_KEPT). */
  previewsKept?: number;
}

/**
 * The registry's pull-only token, from a secret in Kuriko's vault holding JSON {"username","password"}.
 * Read at each deploy, so a rotated token is used from the next one; it goes into the tool's app as an
 * app secret for pulling, and never into a container.
 */
export async function pullCredentialFrom(secrets: AzureSecrets, name: string) {
  const raw = await secrets.read(secrets.ref(name));
  let c: { username?: unknown; password?: unknown } = {};
  try {
    c = JSON.parse(raw) as typeof c;
  } catch {}
  if (typeof c.username !== "string" || typeof c.password !== "string" || !c.username || !c.password)
    throw new Error(`Key Vault secret ${name} must be JSON {"username": ..., "password": ...}: the registry's pull-only token`);
  return { username: c.username, password: c.password };
}

/**
 * Container Apps (tools), ACR Tasks (their images), Key Vault (credentials, read-only; per-user tokens'
 * keys; the key that signs calls to tools), tool addresses as labels on the gateway's own app.
 */
export function createAzureAdapter(cfg: AzureAdapterConfig): CloudAdapter {
  const token = cfg.token ?? tokenSource(process.env);
  const vaults = [vaultOrigin(cfg.vault), ...(cfg.dataSourceVaults ?? []).map(vaultOrigin)];
  const vault = createVaultCall(token, vaults, cfg.fetch);
  const secrets = new AzureSecrets(vault, cfg.vault, vaults);
  const arm = containerAppsApi({ subscription: cfg.subscription, resourceGroup: cfg.resourceGroup, token, ...(cfg.fetch ? { fetch: cfg.fetch } : {}) });
  return {
    name: "azure",
    runtime: new AzureRuntime(arm, new InvokeSigner(vault, cfg.vault, cfg.invokeKey), {
      location: cfg.location,
      environment: cfg.toolsEnvironment,
      gatewaySubnet: cfg.gatewaySubnet,
      registry: `${cfg.registry}.azurecr.io`,
      pullCredential: () => pullCredentialFrom(secrets, cfg.pullSecret),
      doormanImage: cfg.doormanImage,
      ...(cfg.previewsKept !== undefined ? { previewsKept: cfg.previewsKept } : {}),
    }),
    addresses: new AzureAddresses(cfg.toolAddressTags ?? []),
    builder: new AzureBuilder({
      subscription: cfg.subscription,
      resourceGroup: cfg.resourceGroup,
      registry: cfg.registry,
      storageAccount: cfg.storageAccount,
      sourcesContainer: cfg.sourcesContainer,
      token,
      ...(cfg.fetch ? { fetch: cfg.fetch } : {}),
    }),
    secrets,
    keys: new AzureKeys(vault, cfg.vault, cfg.key),
  };
}

/**
 * The adapter from the gateway's settings, as the install's Terraform will set them. Credentials come
 * from the gateway's own managed identity (AZURE_CLIENT_ID names it): the only one allowed to read secrets.
 */
export function fromEnv(env: Env): CloudAdapter {
  return createAzureAdapter({
    subscription: setting(env, "KURIKO_AZURE_SUBSCRIPTION"),
    resourceGroup: setting(env, "KURIKO_AZURE_RESOURCE_GROUP"),
    location: setting(env, "KURIKO_AZURE_LOCATION"),
    toolsEnvironment: setting(env, "KURIKO_AZURE_TOOLS_ENVIRONMENT"),
    gatewaySubnet: setting(env, "KURIKO_AZURE_GATEWAY_SUBNET"),
    registry: setting(env, "KURIKO_AZURE_REGISTRY"),
    storageAccount: setting(env, "KURIKO_AZURE_STORAGE_ACCOUNT"),
    sourcesContainer: setting(env, "KURIKO_AZURE_SOURCES_CONTAINER"),
    vault: setting(env, "KURIKO_AZURE_KEY_VAULT"),
    key: setting(env, "KURIKO_AZURE_USER_TOKENS_KEY"),
    invokeKey: setting(env, "KURIKO_AZURE_INVOKE_KEY"),
    pullSecret: setting(env, "KURIKO_AZURE_PULL_SECRET"),
    doormanImage: setting(env, "KURIKO_AZURE_DOORMAN_IMAGE"),
    dataSourceVaults: setting(env, "KURIKO_AZURE_DATA_SOURCE_VAULTS", "").split(",").filter(Boolean),
    // Labels on the gateway's own app, one per tool's address, made by Terraform (comma-separated).
    toolAddressTags: setting(env, "KURIKO_TOOL_ADDRESS_TAGS").split(",").filter(Boolean),
    token: tokenSource(env),
  });
}
