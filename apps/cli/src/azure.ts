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

/** The names of a vault's secrets (never their values). */
export async function secretNames(vault: string): Promise<string[]> {
  return runJson<string[]>("az", ["keyvault", "secret", "list", "--vault-name", vault, "--query", "[].name", "-o", "json"]);
}

/** Whether the vault has the secret (with any value). */
export async function secretExists(vault: string, name: string): Promise<boolean> {
  return (await secretNames(vault)).includes(name);
}

/** Stores a secret's value as a new version, on stdin. */
export async function storeSecret(vault: string, name: string, value: string, tags = "managed-by=kuriko") {
  await run("az", ["keyvault", "secret", "set", "--vault-name", vault, "--name", name, "--file", "/dev/stdin", "--tags", tags, "-o", "none"], { input: value });
}

/** The names of the subscription's PostgreSQL flexible servers. */
export async function postgresServers(subscription: string): Promise<string[]> {
  return runJson<string[]>("az", ["postgres", "flexible-server", "list", "--subscription", subscription, "--query", "[].name", "-o", "json"]);
}

// ---------------------------------------------------------------- an install's jobs and apps

/** Azure's rule for a resource group's name. */
export const isResourceGroup = (s: string) => /^[-\w.()]{1,90}$/.test(s) && !s.endsWith(".");

/** Where an Azure install is: the module's subscription and resource group. */
export interface AzureInstall {
  cloud: "azure";
  subscription: string;
  resourceGroup: string;
}

/** How this file calls az: a program run with arguments, and maybe stdin. Tests pass their own. */
export type Az = (args: string[], input?: string) => Promise<string>;
export interface AzDeps {
  az?: Az;
  sleep?: (ms: number) => Promise<void>;
}
const realAz: Az = (args, input) => run("az", args, input === undefined ? {} : { input });
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const ARM = "https://management.azure.com";
const APPS_API = "api-version=2025-01-01";
const LOGS = "https://api.loganalytics.io";
/** Container Apps' Microsoft.App resources in the install's resource group. */
const appsUrl = (at: AzureInstall, path: string) => `${ARM}/subscriptions/${at.subscription}/resourceGroups/${at.resourceGroup}/providers/Microsoft.App/${path}`;
const withApi = (url: string) => `${url}${url.includes("?") ? "&" : "?"}${APPS_API}`;

async function rest<T>(az: Az, method: "get" | "post", url: string, body?: unknown, resource?: string): Promise<T> {
  const out = await az(
    ["rest", "--method", method, "--url", url, ...(resource ? ["--resource", resource] : []), ...(body === undefined ? [] : ["--body", "@/dev/stdin"]), "-o", "json"],
    // On stdin: a policy file can be bigger than one argument may be.
    body === undefined ? undefined : JSON.stringify(body),
  );
  return (out.trim() ? JSON.parse(out) : {}) as T;
}

/** Azure's answer for a resource that isn't there. */
const notFound = (e: unknown) => e instanceof CommandError && /ResourceNotFound|\(NotFound\)|Not Found/i.test(e.stderr);

interface JobContainer {
  name?: string;
  image?: string;
  command?: string[];
  args?: string[];
  env?: { name: string; value?: string; secretRef?: string }[];
}
export interface Job {
  properties?: { environmentId?: string; template?: { containers?: JobContainer[] } };
}

/** A Container Apps job in the install's resource group, or null if there's none. */
export async function job(at: AzureInstall, name: string, deps: AzDeps = {}): Promise<Job | null> {
  try {
    return await rest<Job>(deps.az ?? realAz, "get", withApi(appsUrl(at, `jobs/${name}`)));
  } catch (e) {
    if (notFound(e)) return null;
    throw e;
  }
}

/** A setting on a job's container, as the module set it. */
export const jobSetting = (j: Job, name: string) => j.properties?.template?.containers?.[0]?.env?.find((e) => e.name === name)?.value;

/** A Container App in the install's resource group (the gateway, or kuriko-web). */
export async function containerApp(at: AzureInstall, name: string, deps: AzDeps = {}): Promise<{ properties?: { configuration?: { ingress?: { fqdn?: string } } } }> {
  return rest(deps.az ?? realAz, "get", withApi(appsUrl(at, `containerApps/${name}`)));
}

/** Who az is signed in as: a person's sign-in name, or a service principal's app id. */
export async function account(deps: AzDeps = {}): Promise<string> {
  return (await (deps.az ?? realAz)(["account", "show", "--query", "user.name", "-o", "tsv"])).trim();
}

const DONE = ["Succeeded", "Failed", "Stopped", "Degraded"];
/** How often to look at a run, and for its logs, which reach Log Analytics a minute or two after it. */
const POLL_MS = 5_000;
const LOG_POLL_MS = 15_000;
const LOG_POLLS = 40;

/** The Log Analytics query for one run's console lines, oldest first. */
export const runLogsQuery = (execution: string) => {
  if (!/^[a-z0-9-]+$/.test(execution)) throw new Error(`Not an execution name: ${execution}`);
  return `ContainerAppConsoleLogs_CL | where ContainerGroupName_s startswith '${execution}-' | order by _timestamp_d asc | project Log_s`;
};

/**
 * Starts one run of a job and waits for it, then for its logs. With `args`, the run is the job's own
 * container (image, settings, secret references) running `node <args>`. Not az containerapp job start
 * --command/--args, which replaces the whole container for that run, settings and secrets included.
 *
 * Azure records no exit code: a run that succeeded is 0, one that failed is 1, and one that failed
 * without writing anything (an image it couldn't pull, a secret it couldn't read) is null, as on GCP.
 */
export async function runJob(at: AzureInstall, name: string, args?: string[], deps: AzDeps = {}): Promise<{ code: number | null; logs: string[] }> {
  const az = deps.az ?? realAz;
  const sleep = deps.sleep ?? realSleep;
  const j = await job(at, name, { az });
  if (!j) throw new Error(`${at.resourceGroup} has no ${name} job. Is Kuriko applied there yet?`);
  const container = j.properties?.template?.containers?.[0];
  if (args && !container) throw new Error(`Azure gave no container for ${name}.`);
  const body = args ? { containers: [{ ...container, command: ["node"], args }] } : undefined;
  const started = await rest<{ name?: string }>(az, "post", withApi(appsUrl(at, `jobs/${name}/start`)), body);
  const execution = started.name;
  if (!execution) throw new Error(`Azure started ${name} but didn't say which run it is.`);

  let status = "";
  for (;;) {
    status = (await rest<{ properties?: { status?: string } }>(az, "get", withApi(appsUrl(at, `jobs/${name}/executions/${execution}`)))).properties?.status ?? "";
    if (DONE.includes(status)) break;
    await sleep(POLL_MS);
  }

  // The job's environment says which Log Analytics workspace has its console.
  const env = j.properties?.environmentId;
  const workspace = env
    ? (await rest<{ properties?: { appLogsConfiguration?: { logAnalyticsConfiguration?: { customerId?: string } } } }>(az, "get", withApi(`${ARM}${env}`))).properties?.appLogsConfiguration
        ?.logAnalyticsConfiguration?.customerId
    : undefined;
  let logs: string[] = [];
  if (workspace) {
    // Wait until the lines stop arriving (or, for a run that failed at once, until there's clearly nothing).
    for (let poll = 1, seen = -1; poll <= LOG_POLLS; poll++) {
      const r = await rest<{ tables?: { rows?: unknown[][] }[] }>(az, "post", `${LOGS}/v1/workspaces/${workspace}/query`, { query: runLogsQuery(execution) }, LOGS);
      logs = (r.tables?.[0]?.rows ?? []).map((row) => String(row[0] ?? "").replace(/\n$/, "")).filter(Boolean);
      if (logs.length && logs.length === seen) break;
      if (!logs.length && status !== "Succeeded" && poll >= 8) break;
      seen = logs.length;
      await sleep(LOG_POLL_MS);
    }
  }
  if (status === "Succeeded") return { code: 0, logs };
  if (!logs.length) return { code: null, logs: [`run ${execution}: ${status}, and it wrote nothing (the job's execution history in the Azure portal may say why)`] };
  return { code: 1, logs };
}
