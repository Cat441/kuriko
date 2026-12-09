import { NotFoundError } from "@kuriko/adapter-core";
import type { TokenSource } from "./token.ts";

/** Key Vault's REST API version. */
export const KEY_VAULT_API = "7.5";
/** The Entra resource whose tokens Key Vault accepts. */
export const KEY_VAULT_RESOURCE = "https://vault.azure.net";

/** A vault's name: 3–24 letters, digits and single hyphens, starting with a letter (Azure's own rule). */
const VAULT_NAME = /^[a-z](?!.*--)[a-z0-9-]{1,22}[a-z0-9]$/;

export class AzureApiError extends Error {
  override name = "AzureApiError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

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

export type VaultCall = <T = unknown>(method: "GET" | "POST", url: string, body?: unknown) => Promise<T>;

/**
 * Calls Key Vault as Kuriko, only ever at one of `vaults` (origins from vaultOrigin). The address is
 * checked before a token is asked for: the token can read every secret Kuriko can, so a URL built from
 * stored data (a secret ref, say) must never take it anywhere else. Redirects are never followed.
 */
export function createVaultCall(token: TokenSource, vaults: readonly string[], doFetch: typeof fetch = fetch): VaultCall {
  const allowed = new Set(vaults.map(vaultOrigin));
  return async <T>(method: "GET" | "POST", url: string, body?: unknown): Promise<T> => {
    const u = new URL(url);
    if (!allowed.has(u.origin) || u.username || u.password) throw new Error(`Kuriko only calls the Key Vaults it was set up with, not ${u.origin}.`);
    u.searchParams.set("api-version", KEY_VAULT_API);
    const res = await doFetch(u, {
      method,
      headers: { authorization: `Bearer ${await token(KEY_VAULT_RESOURCE)}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) {
      const err = (() => {
        try {
          return (JSON.parse(text) as { error?: { code?: string; message?: string } }).error;
        } catch {
          return undefined;
        }
      })();
      const detail = err ? `${err.code ?? ""}: ${err.message ?? ""}` : text.slice(0, 200);
      if (res.status === 404) throw new NotFoundError(detail);
      throw new AzureApiError(res.status, `${method} ${u.pathname}: ${res.status} ${detail}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  };
}
