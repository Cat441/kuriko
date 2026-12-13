import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { AwsCredentials } from "./sigv4.ts";

/** Where Kuriko's AWS credentials come from. Called before every request; it caches. */
export type CredentialSource = () => Promise<AwsCredentials>;
export type Env = Record<string, string | undefined>;

/** Refreshed this long before they expire, so a request never goes out with credentials about to stop. */
const MARGIN_MS = 5 * 60_000;

/**
 * The install's own identity, from wherever the code runs:
 * - environment variables (AWS_ACCESS_KEY_ID and the rest), as Lambda gives a function its role's;
 * - the container credentials endpoint (AWS_CONTAINER_CREDENTIALS_*), as ECS gives a task its role's;
 * - otherwise the signed-in AWS CLI (`aws configure export-credentials`, which follows AWS_PROFILE), for
 *   people running Kuriko's tasks from a laptop, as Azure's adapter falls back to `az`.
 * Credentials are never logged or put in an error.
 */
export function credentialSource(env: Env = process.env, o: { fetch?: typeof fetch; aws?: (args: string[]) => Promise<string> } = {}): CredentialSource {
  const doFetch = o.fetch ?? fetch;
  const aws = o.aws ?? runAws;
  let cached: AwsCredentials | null = null;
  let pending: Promise<AwsCredentials> | null = null;

  const fresh = (c: AwsCredentials | null): c is AwsCredentials => !!c && (!c.expiresAt || c.expiresAt.getTime() - Date.now() > MARGIN_MS);

  async function load(): Promise<AwsCredentials> {
    if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY)
      return { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}) };
    const url = containerUrl(env);
    if (url) {
      const token = env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE
        ? (await readFile(env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE, "utf8")).trim()
        : env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
      const res = await doFetch(url, { headers: token ? { authorization: token } : {}, redirect: "error", signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`The container credentials endpoint answered ${res.status}`);
      const j = (await res.json()) as { AccessKeyId?: string; SecretAccessKey?: string; Token?: string; Expiration?: string };
      return parsed(j.AccessKeyId, j.SecretAccessKey, j.Token, j.Expiration, "the container credentials endpoint");
    }
    let out: string;
    try {
      out = await aws(["configure", "export-credentials", "--format", "process"]);
    } catch {
      throw new Error("No AWS credentials: not on Lambda or ECS, and the AWS CLI isn't signed in (aws sso login, with AWS_PROFILE set)");
    }
    const j = JSON.parse(out) as { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string; Expiration?: string };
    return parsed(j.AccessKeyId, j.SecretAccessKey, j.SessionToken, j.Expiration, "the AWS CLI");
  }

  return async () => {
    if (fresh(cached)) return cached;
    pending ??= load().finally(() => (pending = null));
    cached = await pending;
    return cached;
  };
}

function parsed(id: string | undefined, secret: string | undefined, token: string | undefined, expiration: string | undefined, from: string): AwsCredentials {
  if (!id || !secret) throw new Error(`${from} gave no AWS credentials`);
  const expiresAt = expiration ? new Date(expiration) : undefined;
  return { accessKeyId: id, secretAccessKey: secret, ...(token ? { sessionToken: token } : {}), ...(expiresAt && !isNaN(expiresAt.getTime()) ? { expiresAt } : {}) };
}

/**
 * The container credentials endpoint, as AWS's SDKs accept it: a relative URI on ECS's fixed address,
 * or a full URI that's HTTPS or on this machine or ECS's / EKS's link-local addresses, so a setting
 * can't send the request (and its token) anywhere else.
 */
export function containerUrl(env: Env): string | null {
  if (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI) return `http://169.254.170.2${env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI.startsWith("/") ? "" : "/"}${env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}`;
  const full = env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  if (!full) return null;
  const u = new URL(full);
  const local = ["127.0.0.1", "[::1]", "localhost", "169.254.170.2", "169.254.170.23", "[fd00:ec2::23]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new Error(`AWS_CONTAINER_CREDENTIALS_FULL_URI must be https, or http on this machine or ECS's address: ${u.origin}`);
  return u.href;
}

const execFileP = promisify(execFile);
async function runAws(args: string[]) {
  const { stdout } = await execFileP("aws", args, { timeout: 60_000 });
  return stdout;
}
