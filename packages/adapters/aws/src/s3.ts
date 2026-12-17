import { NotFoundError } from "@kuriko/adapter-core";
import { AwsApiError, REGION } from "./api.ts";
import type { CredentialSource } from "./credentials.ts";
import { EMPTY_SHA256, presign, sign, uriEncode } from "./sigv4.ts";

/** Bucket names without dots, so the bucket's own hostname has a valid TLS certificate. */
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
/** Kuriko's own keys only: letters, digits and - . _ / in segments that are never "." or "..". */
const KEY = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/?$/;

export interface S3Config {
  bucket: string;
  region: string;
  credentials: CredentialSource;
  fetch?: typeof fetch;
  now?: () => number;
}

const xmlValues = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, "g"))].map((m) => unescapeXml(m[1]!));
const unescapeXml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/**
 * The few S3 calls the builder makes, on one bucket, signed with SigV4. Keys are Kuriko's own, checked
 * to a narrow shape, so they're the same encoded or not: what's signed is what's sent.
 */
export class S3Bucket {
  readonly #cfg: S3Config;
  readonly host: string;

  constructor(cfg: S3Config) {
    if (!BUCKET.test(cfg.bucket)) throw new Error(`Not a bucket name Kuriko uses (no dots): "${cfg.bucket}"`);
    if (!REGION.test(cfg.region)) throw new Error(`Not an AWS region: "${cfg.region}"`);
    this.#cfg = cfg;
    this.host = `${cfg.bucket}.s3.${cfg.region}.amazonaws.com`;
  }

  get bucket() {
    return this.#cfg.bucket;
  }

  #key(key: string) {
    if (!KEY.test(key)) throw new NotFoundError(`Not a key Kuriko uses: ${key}`);
    return key;
  }

  async #call(method: string, key: string, o: { query?: string; headers?: [string, string][]; body?: Buffer } = {}) {
    const path = `/${key}`;
    const signed = sign(
      { method, host: this.host, path, ...(o.query ? { query: o.query } : {}), headers: o.headers ?? [], payloadHash: EMPTY_SHA256 },
      await this.#cfg.credentials(),
      { region: this.#cfg.region, service: "s3", contentSha256Header: true, ...(this.#cfg.now ? { now: new Date(this.#cfg.now()) } : {}) },
    );
    const res = await (this.#cfg.fetch ?? fetch)(`https://${this.host}${path}${o.query ? `?${o.query}` : ""}`, {
      method,
      headers: { ...Object.fromEntries(o.headers ?? []), ...signed.headers },
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    return res;
  }

  static async error(res: Response) {
    const text = await res.text().catch(() => "");
    const code = xmlValues(text, "Code")[0] ?? `HTTP${res.status}`;
    const message = xmlValues(text, "Message")[0] ?? res.statusText;
    return new AwsApiError(code, res.status, message);
  }

  /** A URL that takes one PUT of `key`, only while nothing is there (If-None-Match: *), until it expires. */
  async uploadLink(key: string, ttlSeconds: number) {
    const creds = await this.#cfg.credentials();
    const now = this.#cfg.now?.() ?? Date.now();
    // A presigned URL stops working when the credentials that signed it do.
    const ttl = creds.expiresAt ? Math.min(ttlSeconds, Math.floor((creds.expiresAt.getTime() - now) / 1000)) : ttlSeconds;
    if (ttl < 60) throw new Error("The install's AWS credentials expire too soon to sign an upload link");
    const headers: [string, string][] = [["if-none-match", "*"]];
    const { query } = presign(
      { method: "PUT", host: this.host, path: `/${this.#key(key)}`, headers, payloadHash: "UNSIGNED-PAYLOAD" },
      creds,
      { region: this.#cfg.region, service: "s3", expiresIn: ttl, now: new Date(now) },
    );
    return { url: `https://${this.host}/${key}?${query}`, headers: Object.fromEntries(headers), expiresAt: new Date(now + ttl * 1000) };
  }

  /** Size in bytes, or null if there's nothing at `key`. */
  async size(key: string) {
    const res = await this.#call("HEAD", this.#key(key));
    if (res.status === 404) return null;
    if (!res.ok) throw new AwsApiError(`HTTP${res.status}`, res.status, `HEAD ${key}`);
    return Number(res.headers.get("content-length") ?? 0);
  }

  async get(key: string) {
    const res = await this.#call("GET", this.#key(key));
    if (res.status === 404) return null;
    if (!res.ok) throw await S3Bucket.error(res);
    return Buffer.from(await res.arrayBuffer());
  }

  /** Copies `from` to `to` in this bucket, only if nothing is at `to` yet. */
  async copyNew(from: string, to: string) {
    const res = await this.#call("PUT", this.#key(to), {
      headers: [
        ["if-none-match", "*"],
        ["x-amz-copy-source", `/${this.#cfg.bucket}/${uriEncode(this.#key(from)).replace(/%2F/g, "/")}`],
      ],
    });
    if (res.status === 412) return; // already there
    if (res.status === 404) throw new NotFoundError(`Nothing at ${from}`);
    if (!res.ok) throw await S3Bucket.error(res);
    // A copy can fail after S3 answers 200: the error is then in the body.
    const text = await res.text();
    if (text.includes("<Error>")) throw await S3Bucket.error(new Response(text, { status: 500 }));
  }

  /** Every key under `prefix`, with every version (the bucket keeps versions, for Lambda). */
  async versions(prefix: string) {
    const out: { key: string; version: string }[] = [];
    let marker = "";
    for (;;) {
      const q = `prefix=${uriEncode(this.#key(prefix))}&versions${marker}`;
      const res = await this.#call("GET", "", { query: q });
      if (!res.ok) throw await S3Bucket.error(res);
      const xml = await res.text();
      for (const m of xml.matchAll(/<(?:Version|DeleteMarker)>([\s\S]*?)<\/(?:Version|DeleteMarker)>/g)) {
        const [key] = xmlValues(m[1]!, "Key");
        const [version] = xmlValues(m[1]!, "VersionId");
        if (key !== undefined && version !== undefined) out.push({ key, version });
      }
      if (xmlValues(xml, "IsTruncated")[0] !== "true") return out;
      const [k] = xmlValues(xml, "NextKeyMarker");
      const [v] = xmlValues(xml, "NextVersionIdMarker");
      marker = `&key-marker=${uriEncode(k ?? "")}${v ? `&version-id-marker=${uriEncode(v)}` : ""}`;
    }
  }

  /** The current keys under `prefix`. */
  async list(prefix: string) {
    const keys: string[] = [];
    let token = "";
    for (;;) {
      const q = `${token ? `continuation-token=${uriEncode(token)}&` : ""}list-type=2&prefix=${uriEncode(this.#key(prefix))}`;
      const res = await this.#call("GET", "", { query: q });
      if (!res.ok) throw await S3Bucket.error(res);
      const xml = await res.text();
      keys.push(...xmlValues(xml, "Key"));
      if (xmlValues(xml, "IsTruncated")[0] !== "true") return keys;
      token = xmlValues(xml, "NextContinuationToken")[0] ?? "";
    }
  }

  /** Deletes one version of one key for good. */
  async deleteVersion(key: string, version: string) {
    if (!/^[A-Za-z0-9._-]{1,1024}$/.test(version)) throw new Error(`Not an S3 version id: ${version}`);
    const res = await this.#call("DELETE", this.#key(key), { query: `versionId=${uriEncode(version)}` });
    if (!res.ok && res.status !== 404) throw await S3Bucket.error(res);
  }
}
