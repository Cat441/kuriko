import { NotFoundError } from "@kuriko/adapter-core";
import { authedFetch, AzureApiError, type AuthedFetch } from "./http.ts";
import type { TokenSource } from "./token.ts";

export const ARM = "https://management.azure.com";
/** Container Apps' Resource Manager API version. */
export const CONTAINER_APPS_API = "2024-03-01";

const SUBSCRIPTION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESOURCE_GROUP = /^[A-Za-z0-9._()-]{0,89}[A-Za-z0-9_()-]$/;

export interface ArmApi {
  /** /subscriptions/<s>/resourceGroups/<g>/providers/Microsoft.App */
  readonly base: string;
  /** JSON in and out; a 404 is NotFoundError. A change Azure finishes later (201/202) is waited for. */
  call<T = unknown>(method: "GET" | "PUT" | "PATCH" | "POST" | "DELETE", path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: T; etag: string | null }>;
}

/**
 * Resource Manager, as Kuriko, only for Container Apps in one resource group (the tools'): the
 * gateway's role is there, but a bug shouldn't reach anything else. Also Azure's own operation
 * status addresses for this subscription, which it hands out for changes that finish later.
 */
export function containerAppsApi(o: { subscription: string; resourceGroup: string; token: TokenSource; fetch?: typeof fetch; timeoutMs?: number; pollMs?: number }): ArmApi {
  if (!SUBSCRIPTION.test(o.subscription)) throw new Error(`Not a subscription id: "${o.subscription}"`);
  if (!RESOURCE_GROUP.test(o.resourceGroup)) throw new Error(`Not a resource group name: "${o.resourceGroup}"`);
  const base = `/subscriptions/${o.subscription}/resourceGroups/${o.resourceGroup}/providers/Microsoft.App`;
  const operations = `/subscriptions/${o.subscription}/providers/Microsoft.App/locations/`;
  const send: AuthedFetch = authedFetch({
    token: o.token,
    resource: ARM,
    allowed: (u) => u.origin === ARM && (u.pathname.toLowerCase().startsWith(`${base.toLowerCase()}/`) || u.pathname.toLowerCase().startsWith(operations.toLowerCase())),
    refusal: (u) => `Kuriko only calls Resource Manager for its tools' Container Apps, not ${u.origin}${u.pathname}.`,
    ...(o.fetch ? { fetch: o.fetch } : {}),
  });

  const parse = async (res: Response, what: string) => {
    const text = await res.text();
    let json: { error?: { code?: string; message?: string } } & Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {}
    if (!res.ok) {
      const detail = json.error ? `${json.error.code ?? ""}: ${json.error.message ?? ""}` : text.slice(0, 300);
      if (res.status === 404) throw new NotFoundError(detail);
      throw new AzureApiError(res.status, json.error?.code ?? "", `${what}: ${res.status} ${detail}`);
    }
    return json;
  };

  /** Follows Azure-AsyncOperation (or Location) until the change has finished, or failed. */
  async function wait(res: Response, what: string) {
    const status = res.headers.get("azure-asyncoperation");
    const location = res.headers.get("location");
    const deadline = Date.now() + (o.timeoutMs ?? 600_000);
    if (status) {
      for (;;) {
        const s = (await parse(await send(status), what)) as { status?: string; error?: { message?: string } };
        if (s.status === "Succeeded") return;
        if (s.status === "Failed" || s.status === "Canceled") throw new AzureApiError(500, s.status, `${what}: ${s.error?.message ?? s.status}`);
        if (Date.now() > deadline) throw new Error(`${what}: Azure hasn't finished after ${Math.round((o.timeoutMs ?? 600_000) / 1000)}s`);
        await new Promise((r) => setTimeout(r, o.pollMs ?? 3000));
      }
    }
    if (location) {
      for (let r = await send(location); r.status === 202; r = await send(location)) {
        if (Date.now() > deadline) throw new Error(`${what}: Azure hasn't finished`);
        await new Promise((res) => setTimeout(res, o.pollMs ?? 3000));
      }
    }
  }

  return {
    base,
    async call<T>(method: "GET" | "PUT" | "PATCH" | "POST" | "DELETE", path: string, body?: unknown, headers: Record<string, string> = {}) {
      const u = new URL(`${ARM}${base}${path}`);
      u.searchParams.set("api-version", CONTAINER_APPS_API);
      const what = `${method} ${path}`;
      const res = await send(u, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const etag = res.headers.get("etag");
      if (res.status === 201 || res.status === 202) {
        const first = res.status === 201 ? await res.clone().text() : "";
        await parse(res, what);
        await wait(res, what);
        return { status: res.status, body: (first ? JSON.parse(first) : {}) as T, etag };
      }
      return { status: res.status, body: (await parse(res, what)) as T, etag };
    },
  };
}
