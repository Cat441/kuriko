import { authedFetch, jsonCall, type JsonCall } from "./http.ts";
import type { TokenSource } from "./token.ts";

/** Key Vault's REST API version. */
export const KEY_VAULT_API = "7.5";
/** The Entra resource whose tokens Key Vault accepts. */
export const KEY_VAULT_RESOURCE = "https://vault.azure.net";

/** A vault's name: 3–24 letters, digits and single hyphens, starting with a letter (Azure's own rule). */
const VAULT_NAME = /^[a-z](?!.*--)[a-z0-9-]{1,22}[a-z0-9]$/;

/**
 * A vault's origin, https://<name>.vault.azure.net, from its URL (as Terraform outputs it, with or
 * without a trailing slash). Anything else is refused: only Azure's public cloud for now.
 */
export function vaultOrigin(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`Not a Key Vault URL: "${url}"`);
  }
  const name = u.hostname.endsWith(".vault.azure.net") ? u.hostname.slice(0, -".vault.azure.net".length) : "";
  if (u.protocol !== "https:" || u.port || u.username || u.password || !VAULT_NAME.test(name) || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash)
    throw new Error(`Not a Key Vault URL (https://<name>.vault.azure.net): "${url}"`);
  return u.origin;
}

export type VaultCall = JsonCall;

/**
 * Calls Key Vault as Kuriko, only ever at one of `vaults` (origins from vaultOrigin). The address is
 * checked before a token is asked for: the token can read every secret Kuriko can, so a URL built from
 * stored data (a secret ref, say) must never take it anywhere else. Redirects are never followed.
 */
export function createVaultCall(token: TokenSource, vaults: readonly string[], doFetch: typeof fetch = fetch): VaultCall {
  const allowed = new Set(vaults.map(vaultOrigin));
  return jsonCall(
    authedFetch({ token, resource: KEY_VAULT_RESOURCE, allowed: (u) => allowed.has(u.origin), refusal: (u) => `Kuriko only calls the Key Vaults it was set up with, not ${u.origin}.`, fetch: doFetch }),
    KEY_VAULT_API,
  );
}
