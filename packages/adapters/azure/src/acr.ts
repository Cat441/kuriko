import { NotFoundError } from "@kuriko/adapter-core";
import { authedFetch, AzureApiError, jsonCall, type JsonCall } from "./http.ts";
import type { TokenSource } from "./token.ts";

export const ARM = "https://management.azure.com";
/** ACR's Resource Manager API version that has scheduleRun and runs (the one az acr build uses). */
export const ACR_API = "2019-06-01-preview";

const SUBSCRIPTION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESOURCE_GROUP = /^[A-Za-z0-9._()-]{0,89}[A-Za-z0-9_()-]$/;
const REGISTRY = /^[A-Za-z0-9]{5,50}$/;
/** A repository Kuriko pushes to: one per tool, named after it. */
const REPOSITORY = /^[a-z][a-z0-9-]*[a-z0-9]$|^[a-z]$/;

export interface AcrRun {
  runId?: string;
  status?: string;
  outputImages?: { registry?: string; repository?: string; tag?: string; digest?: string }[];
}

/** Resource Manager, as Kuriko, only at management.azure.com, and only under this one registry. */
export function registryApi(o: { subscription: string; resourceGroup: string; registry: string; token: TokenSource; fetch?: typeof fetch }) {
  if (!SUBSCRIPTION.test(o.subscription)) throw new Error(`Not a subscription id: "${o.subscription}"`);
  if (!RESOURCE_GROUP.test(o.resourceGroup)) throw new Error(`Not a resource group name: "${o.resourceGroup}"`);
  if (!REGISTRY.test(o.registry)) throw new Error(`Not a container registry name: "${o.registry}"`);
  const base = `/subscriptions/${o.subscription}/resourceGroups/${o.resourceGroup}/providers/Microsoft.ContainerRegistry/registries/${o.registry}`;
  const fetchArm = authedFetch({
    token: o.token,
    resource: ARM,
    // Under this registry only: the gateway's role is on it, but a bug shouldn't reach anything else.
    allowed: (u) => u.origin === ARM && (u.pathname === base || u.pathname.startsWith(`${base}/`) || u.pathname.startsWith("/subscriptions/" + o.subscription + "/providers/Microsoft.ContainerRegistry/locations/")),
    refusal: (u) => `Kuriko only calls Resource Manager for its own registry, not ${u.origin}${u.pathname}.`,
    ...(o.fetch ? { fetch: o.fetch } : {}),
  });
  const call: JsonCall = jsonCall(fetchArm, ACR_API);

  return {
    loginServer: `${o.registry.toLowerCase()}.azurecr.io`,

    /**
     * Starts a quick run. scheduleRun is a long-running operation: Azure may answer with the run, or
     * with 202 and a Location to poll, whose answer is the run.
     */
    async scheduleRun(body: unknown): Promise<AcrRun> {
      const u = new URL(`${ARM}${base}/scheduleRun`);
      u.searchParams.set("api-version", ACR_API);
      let res = await fetchArm(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      for (let i = 0; res.status === 202 && i < 60; i++) {
        const next = res.headers.get("location") ?? res.headers.get("azure-asyncoperation");
        if (!next) break;
        await new Promise((r) => setTimeout(r, Math.min(5, Number(res.headers.get("retry-after")) || 1) * 1000));
        res = await fetchArm(next);
      }
      const text = await res.text();
      if (!res.ok || res.status === 202) throw new AzureApiError(res.status, "", `Couldn't start the build: ${res.status} ${text.slice(0, 300)}`);
      const run = (JSON.parse(text) as { properties?: AcrRun }).properties;
      if (!run?.runId) throw new Error(`Azure started no build: ${text.slice(0, 300)}`);
      return run;
    },

    async run(runId: string): Promise<AcrRun> {
      return (await call<{ properties?: AcrRun }>("GET", `${ARM}${base}/runs/${runId}`)).properties ?? {};
    },

    /** A link to the run's log, on Microsoft's own storage. */
    async logLink(runId: string): Promise<string> {
      return (await call<{ logLink?: string }>("POST", `${ARM}${base}/runs/${runId}/listLogSasUrl`)).logLink ?? "";
    },
  };
}

/**
 * The registry's own API (<name>.azurecr.io), for what Resource Manager can't do: list a tool's images
 * and delete them. Kuriko's Entra token is exchanged there for a registry token scoped to one
 * repository and the actions asked for. Only ever at this one registry's address.
 */
export function registryData(o: { loginServer: string; token: TokenSource; fetch?: typeof fetch }) {
  const origin = `https://${o.loginServer}`;
  if (!/^[a-z0-9]{5,50}\.azurecr\.io$/.test(o.loginServer)) throw new Error(`Not a registry address: "${o.loginServer}"`);
  const doFetch = o.fetch ?? fetch;
  const send = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const u = new URL(path, origin);
    if (u.origin !== origin) throw new Error(`Kuriko only calls its own registry, not ${u.origin}.`);
    return doFetch(u, { method: init.method ?? "GET", headers: init.headers ?? {}, ...(init.body === undefined ? {} : { body: init.body }), redirect: "error", signal: AbortSignal.timeout(60_000) });
  };
  const form = (fields: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

  async function token(repository: string, actions: string): Promise<string> {
    if (!REPOSITORY.test(repository)) throw new NotFoundError(`Not a tool's repository: ${repository}`);
    const ex = await send("/oauth2/exchange", form({ grant_type: "access_token", service: o.loginServer, access_token: await o.token(ARM) }));
    const refresh = ((await ex.json().catch(() => ({}))) as { refresh_token?: string }).refresh_token;
    if (!ex.ok || !refresh) throw new AzureApiError(ex.status, "", `The registry didn't accept Kuriko's sign-in: ${ex.status}`);
    const tk = await send("/oauth2/token", form({ grant_type: "refresh_token", service: o.loginServer, scope: `repository:${repository}:${actions}`, refresh_token: refresh }));
    const access = ((await tk.json().catch(() => ({}))) as { access_token?: string }).access_token;
    if (!tk.ok || !access) throw new AzureApiError(tk.status, "", `The registry gave no token for ${repository}: ${tk.status}`);
    return access;
  }

  return {
    /** Digests of every image in `repository`; [] if it was never pushed to. */
    async digests(repository: string): Promise<string[]> {
      const bearer = { authorization: `Bearer ${await token(repository, "metadata_read")}` };
      const out: string[] = [];
      let path: string | null = `/acr/v1/${repository}/_manifests?n=100`;
      while (path) {
        const res = await send(path, { headers: bearer });
        if (res.status === 404) return out;
        if (!res.ok) throw new AzureApiError(res.status, "", `Couldn't list ${repository}'s images: ${res.status} ${(await res.text()).slice(0, 200)}`);
        for (const m of ((await res.json()) as { manifests?: { digest?: string }[] }).manifests ?? []) if (m.digest) out.push(m.digest);
        // The next page, if any, is a path on this registry: send() refuses anything else.
        path = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1] ?? null;
      }
      return out;
    },

    /** Deletes `repository` and every image in it. Deleting one that isn't there is fine. */
    async deleteRepository(repository: string) {
      const res = await send(`/acr/v1/${repository}`, { method: "DELETE", headers: { authorization: `Bearer ${await token(repository, "delete")}` } });
      if (res.ok || res.status === 404) return;
      throw new AzureApiError(res.status, "", `Couldn't delete ${repository}'s images: ${res.status} ${(await res.text()).slice(0, 200)}`);
    },
  };
}
