import { execFile } from "node:child_process";
import type { Env } from "@kuriko/adapter-core";

/** An Entra access token for `resource` (e.g. https://vault.azure.net), as this install's own identity. */
export type TokenSource = (resource: string) => Promise<string>;

interface Token {
  token: string;
  /** ms since the epoch. */
  expiresAt: number;
}

/** Runs `az account get-access-token` and returns its JSON output. Replaced in tests. */
export type AzRunner = (resource: string) => Promise<string>;

const MANAGED_IDENTITY_API = "2019-08-01";
/** Get a new token this long before the old one runs out. */
const EARLY_MS = 5 * 60_000;
/** When a token's expiry is unknown, keep it this long. Entra tokens last an hour or more. */
const UNKNOWN_EXPIRY_MS = 10 * 60_000;

const runAz: AzRunner = (resource) =>
  new Promise((resolve, reject) =>
    execFile("az", ["account", "get-access-token", "--resource", resource, "--output", "json"], { timeout: 30_000 }, (err, stdout, stderr) =>
      err ? reject(new Error(`az account get-access-token failed: ${stderr.trim() || err.message}. Sign in with az login.`)) : resolve(stdout),
    ),
  );

/**
 * Tokens from Container Apps' managed identity endpoint, which Azure gives the container as
 * IDENTITY_ENDPOINT and IDENTITY_HEADER. AZURE_CLIENT_ID picks a user-assigned identity, which is what
 * Kuriko's Terraform gives the gateway. Without the endpoint (a laptop, the contract tests), the
 * signed-in `az` account's token. Microsoft's @azure/identity does the same with many more dependencies.
 *
 * Tokens are cached until shortly before they expire, and callers asking at once share one request.
 */
export function tokenSource(env: Env, o: { fetch?: typeof fetch; az?: AzRunner; now?: () => number } = {}): TokenSource {
  const doFetch = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const cache = new Map<string, Promise<Token>>();
  const endpoint = env.IDENTITY_ENDPOINT;
  const header = env.IDENTITY_HEADER;

  async function managedIdentity(resource: string): Promise<Token> {
    const url = new URL(endpoint!);
    url.searchParams.set("resource", resource);
    url.searchParams.set("api-version", MANAGED_IDENTITY_API);
    if (env.AZURE_CLIENT_ID) url.searchParams.set("client_id", env.AZURE_CLIENT_ID);
    const res = await doFetch(url, { headers: { "X-IDENTITY-HEADER": header! }, redirect: "error", signal: AbortSignal.timeout(30_000) });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_on?: string | number; message?: string; error_description?: string };
    if (!res.ok || !body.access_token)
      throw new Error(`Azure's managed identity endpoint gave no token for ${resource}: ${res.status} ${body.error_description ?? body.message ?? ""}`.trim());
    const seconds = Number(body.expires_on);
    return { token: body.access_token, expiresAt: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : now() + UNKNOWN_EXPIRY_MS };
  }

  async function az(resource: string): Promise<Token> {
    const out = JSON.parse(await (o.az ?? runAz)(resource)) as { accessToken?: string; expires_on?: number };
    if (!out.accessToken) throw new Error(`az gave no token for ${resource}`);
    // expires_on (seconds) is in az 2.54 and later; older versions only have a local-time string.
    return { token: out.accessToken, expiresAt: out.expires_on ? out.expires_on * 1000 : now() + UNKNOWN_EXPIRY_MS };
  }

  return async (resource) => {
    let pending = cache.get(resource);
    if (pending) {
      const t = await pending.catch(() => null);
      if (t && t.expiresAt - EARLY_MS > now()) return t.token;
      if (cache.get(resource) !== pending) return (await cache.get(resource)!).token; // another caller is already renewing
    }
    pending = endpoint && header ? managedIdentity(resource) : az(resource);
    cache.set(resource, pending);
    pending.catch(() => cache.get(resource) === pending && cache.delete(resource));
    return (await pending).token;
  };
}
