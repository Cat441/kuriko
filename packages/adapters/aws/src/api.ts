import type { CredentialSource } from "./credentials.ts";
import { sha256Hex, sign } from "./sigv4.ts";

/** An AWS region code, e.g. eu-west-2: checked before it goes into a hostname. */
export const REGION = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
export const ACCOUNT = /^\d{12}$/;

/** An error AWS answered with: its type (e.g. ResourceNotFoundException), HTTP status and message. */
export class AwsApiError extends Error {
  override name = "AwsApiError";
  readonly type: string;
  readonly status: number;
  constructor(type: string, status: number, message: string) {
    super(`${type}: ${message}`);
    this.type = type;
    this.status = status;
  }
}

/**
 * Calls an AWS JSON (1.1) API, such as KMS or Secrets Manager: a signed POST to the service's
 * endpoint in `region`, never anywhere else, with no redirects followed.
 */
export type AwsJsonCall = <T>(service: AwsJsonService, region: string, action: string, body: object) => Promise<T>;
export type AwsJsonService = "kms" | "secretsmanager" | "codebuild" | "logs" | "cloudtrail";
const TARGET_PREFIX: Record<AwsJsonService, string> = {
  kms: "TrentService",
  secretsmanager: "secretsmanager",
  codebuild: "CodeBuild_20161006",
  logs: "Logs_20140328",
  cloudtrail: "com.amazonaws.cloudtrail.v20131101.CloudTrail_20131101",
};

export function awsJsonCall(credentials: CredentialSource, doFetch: typeof fetch = fetch): AwsJsonCall {
  return async <T>(service: AwsJsonService, region: string, action: string, body: object) => {
    if (!REGION.test(region)) throw new Error(`Not an AWS region: "${region}"`);
    if (!/^[A-Za-z]+$/.test(action)) throw new Error(`Not an AWS action: "${action}"`);
    const host = `${service}.${region}.amazonaws.com`;
    const payload = JSON.stringify(body);
    const headers: [string, string][] = [
      ["content-type", "application/x-amz-json-1.1"],
      ["x-amz-target", `${TARGET_PREFIX[service]}.${action}`],
    ];
    const signed = sign({ method: "POST", host, path: "/", headers, payloadHash: sha256Hex(payload) }, await credentials(), { region, service });
    const res = await doFetch(`https://${host}/`, {
      method: "POST",
      headers: { ...Object.fromEntries(headers), ...signed.headers },
      body: payload,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (res.ok) return (text ? JSON.parse(text) : {}) as T;
    let type = `HTTP${res.status}`;
    let message = text.slice(0, 300);
    try {
      const j = JSON.parse(text) as { __type?: string; message?: string; Message?: string };
      // "__type" may be namespaced: "com.amazonaws.kms#NotFoundException".
      if (j.__type) type = j.__type.slice(j.__type.lastIndexOf("#") + 1);
      message = j.message ?? j.Message ?? message;
    } catch {
      // not JSON: keep the text
    }
    throw new AwsApiError(type, res.status, message);
  };
}

/**
 * Calls an AWS REST JSON API, such as Lambda Web Functions: a signed request to the service's
 * endpoint in `region`, never anywhere else, with no redirects followed. `path` is as sent on the
 * wire; callers put only names they've checked into it.
 */
export type AwsRestCall = <T>(service: AwsRestService, region: string, method: string, path: string, body?: object) => Promise<T>;
export type AwsRestService = "lambda";
const REST_PATH = /^\/[A-Za-z0-9\-._~/%]*(\?[A-Za-z0-9\-._~=&%]*)?$/;

export function awsRestCall(credentials: CredentialSource, doFetch: typeof fetch = fetch): AwsRestCall {
  return async <T>(service: AwsRestService, region: string, method: string, path: string, body?: object) => {
    if (!REGION.test(region)) throw new Error(`Not an AWS region: "${region}"`);
    if (!/^(GET|PUT|POST|PATCH|DELETE)$/.test(method)) throw new Error(`Not a method Kuriko uses: "${method}"`);
    if (!REST_PATH.test(path)) throw new Error(`Not a path Kuriko uses: "${path}"`);
    const host = `${service}.${region}.amazonaws.com`;
    const url = new URL(`https://${host}${path}`);
    const payload = body === undefined ? "" : JSON.stringify(body);
    const headers: [string, string][] = body === undefined ? [] : [["content-type", "application/json"]];
    const signed = sign({ method, host, path: url.pathname, query: url.search.slice(1), headers, payloadHash: sha256Hex(payload) }, await credentials(), { region, service });
    const res = await doFetch(url, {
      method,
      headers: { ...Object.fromEntries(headers), ...signed.headers },
      ...(body === undefined ? {} : { body: payload }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (res.ok) return (text ? JSON.parse(text) : {}) as T;
    // REST APIs name the error in a header ("ResourceNotFoundException", or with ":<link>" after it).
    let type = (res.headers.get("x-amzn-errortype") ?? "").split(":")[0] || `HTTP${res.status}`;
    let message = text.slice(0, 300);
    try {
      const j = JSON.parse(text) as { __type?: string; message?: string; Message?: string };
      if (j.__type && type.startsWith("HTTP")) type = j.__type.slice(j.__type.lastIndexOf("#") + 1);
      message = j.message ?? j.Message ?? message;
    } catch {
      // not JSON: keep the text
    }
    throw new AwsApiError(type, res.status, message);
  };
}
