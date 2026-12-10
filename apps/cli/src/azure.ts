// The Azure CLI (az) calls the kuriko command makes for an Azure install. Secret values reach az on
// stdin only: never as an argument, never written to disk.
import { CommandError, run, runJson } from "./exec.ts";

/** Azure's rule for a subscription id. */
export const isSubscriptionId = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
/** Key Vault's rule for a vault's name: 3 to 24 letters, digits and hyphens, starting with a letter. */
export const isVaultName = (s: string) => /^[a-zA-Z](?!.*--)[a-zA-Z0-9-]{1,22}[a-zA-Z0-9]$/.test(s);
/** Azure Database for PostgreSQL's rule for a server's name (it's part of its address). */
export const isPostgresServerName = (s: string) => /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(s);

/** Fails with what to do if az isn't signed in. */
export async function requireSignIn() {
  try {
    await run("az", ["account", "show", "-o", "none"]);
  } catch (e) {
    if (e instanceof CommandError && e.code === null) throw new Error("The Azure CLI (az) isn't installed: https://learn.microsoft.com/cli/azure/install-azure-cli");
    throw new Error("The Azure CLI isn't signed in. Run az login, then this again.");
  }
}

/** Whether the vault has the secret (with any value), or null if it doesn't. */
export async function secretExists(vault: string, name: string): Promise<boolean> {
  const names = await runJson<string[]>("az", ["keyvault", "secret", "list", "--vault-name", vault, "--query", "[].name", "-o", "json"]);
  return names.includes(name);
}

/** Stores a secret's value as a new version, on stdin. */
export async function storeSecret(vault: string, name: string, value: string, tags = "managed-by=kuriko") {
  await run("az", ["keyvault", "secret", "set", "--vault-name", vault, "--name", name, "--file", "/dev/stdin", "--tags", tags, "-o", "none"], { input: value });
}

/** The names of the subscription's PostgreSQL flexible servers. */
export async function postgresServers(subscription: string): Promise<string[]> {
  return runJson<string[]>("az", ["postgres", "flexible-server", "list", "--subscription", subscription, "--query", "[].name", "-o", "json"]);
}
