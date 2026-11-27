import { GoogleAuth } from "google-auth-library";
import { NotFoundError } from "@kuriko/adapter-core";

export class GcpApiError extends Error {
  override name = "GcpApiError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Call = <T = unknown>(method: string, url: string, body?: unknown) => Promise<T>;

/**
 * Minimal authenticated JSON client for Google's REST APIs. Uses Application Default Credentials:
 * the service's own identity on Cloud Run, `gcloud auth application-default login` on a laptop.
 * REST instead of Google's gRPC client libraries keeps the gateway image small.
 */
export type AuthedFetch = (url: string, init?: RequestInit) => Promise<Response>;

const defaultAuth = () => new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });

/** fetch with this identity's access token, for the few calls that need more than JSON in and out. */
export function createAuthedFetch(auth = defaultAuth()): AuthedFetch {
  return async (url, init = {}) => {
    const token = await auth.getAccessToken();
    return fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` } });
  };
}

export function createApi(authed: AuthedFetch = createAuthedFetch()): Call {
  return async <T>(method: string, url: string, body?: unknown): Promise<T> => {
    const res = await authed(url, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      const detail = (() => {
        try {
          return (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text;
        } catch {
          return text;
        }
      })();
      if (res.status === 404) throw new NotFoundError(detail);
      throw new GcpApiError(res.status, `${method} ${new URL(url).pathname}: ${res.status} ${detail}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  };
}
