import { NotFoundError } from "@kuriko/adapter-core";
import type { TokenSource } from "./token.ts";

/** fetch, as Kuriko, to one Azure service. */
export type AuthedFetch = (url: string | URL, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<Response>;

/**
 * fetch with an Entra token for `resource`, only at addresses `allowed` accepts: checked before the
 * token is asked for, since a token reads or writes whatever Kuriko can there. Redirects are never
 * followed, so an answer can't lead the token anywhere else. `refusal` says what was refused.
 */
export function authedFetch(o: {
  token: TokenSource;
  resource: string;
  allowed: (u: URL) => boolean;
  refusal: (u: URL) => string;
  fetch?: typeof fetch;
}): AuthedFetch {
  const doFetch = o.fetch ?? fetch;
  return async (url, init = {}) => {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password || !o.allowed(u)) throw new Error(o.refusal(u));
    return doFetch(u, {
      method: init.method ?? "GET",
      headers: { ...init.headers, authorization: `Bearer ${await o.token(o.resource)}` },
      ...(init.body === undefined ? {} : { body: init.body }),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
  };
}

export class AzureApiError extends Error {
  override name = "AzureApiError";
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type JsonCall = <T = unknown>(method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown) => Promise<T>;

/**
 * JSON in and out, for the Azure APIs that answer errors as { error: { code, message } } (Key Vault,
 * Resource Manager). Adds `api-version`. A 404 is NotFoundError.
 */
export function jsonCall(call: AuthedFetch, apiVersion: string): JsonCall {
  return async <T>(method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown): Promise<T> => {
    const u = new URL(url);
    u.searchParams.set("api-version", apiVersion);
    const res = await call(u, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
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
      throw new AzureApiError(res.status, err?.code ?? "", `${method} ${u.pathname}: ${res.status} ${detail}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  };
}
