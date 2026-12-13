import { createHash, createHmac } from "node:crypto";

/**
 * AWS Signature Version 4, header form, as AWS's signing docs describe it (and checked against AWS's
 * own test suite: sigv4-vectors.json). Written here rather than taken from AWS's SDK, which would add
 * megabytes to the gateway image for a few dozen lines.
 */

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** When they stop working, if they do. */
  expiresAt?: Date;
}

export interface SignableRequest {
  method: string;
  host: string;
  /** The path as sent on the wire. Normalized and URI-encoded here, as non-S3 services expect. */
  path: string;
  /** The query string as sent, without "?". */
  query?: string;
  /** Headers to sign besides host and x-amz-*, as name and value (a name may repeat). */
  headers?: ReadonlyArray<readonly [string, string]>;
  /** The body's SHA-256 (hex), or UNSIGNED-PAYLOAD. Default: the empty body's. */
  payloadHash?: string;
}

export interface SignOptions {
  region: string;
  service: string;
  now?: Date;
  /** Also send (and sign) x-amz-content-sha256 with the payload hash. */
  contentSha256Header?: boolean;
}

export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data, "utf8").digest();

/** UriEncode as SigV4 defines it: every byte but A–Z a–z 0–9 - . _ ~, as %XX with upper-case hex. */
export function uriEncode(s: string) {
  let out = "";
  for (const b of Buffer.from(s, "utf8")) {
    const c = String.fromCharCode(b);
    out += /[A-Za-z0-9\-._~]/.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** Decodes %XX escapes only ("+" stays a plus); a stray "%" is left as it is. */
function percentDecode(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Dot segments resolved and empty segments dropped (keeping a trailing slash), then each segment encoded. */
export function canonicalUri(path: string) {
  const out: string[] = [];
  const parts = (path || "/").split("/");
  for (const p of parts) {
    if (p === "" || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(uriEncode(p));
  }
  const trailing = path.length > 1 && (path.endsWith("/") || path.endsWith("/.") || path.endsWith("/..")) && out.length > 0;
  return `/${out.join("/")}${trailing ? "/" : ""}`;
}

/** Each name and value decoded then encoded once, sorted by name and then value. */
export function canonicalQuery(query: string | undefined) {
  if (!query) return "";
  const pairs = query
    .split("&")
    .filter((p) => p !== "")
    .map((p) => {
      const i = p.indexOf("=");
      const [k, v] = i === -1 ? [p, ""] : [p.slice(0, i), p.slice(i + 1)];
      return [uriEncode(percentDecode(k)), uriEncode(percentDecode(v))] as const;
    });
  pairs.sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

const amzDate = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/**
 * The headers that make `req` a signed request: x-amz-date, x-amz-security-token (temporary
 * credentials), x-amz-content-sha256 (if asked), and authorization. The request must then be sent
 * exactly as described: same method, host, path, query and signed headers.
 */
export function sign(req: SignableRequest, creds: AwsCredentials, o: SignOptions) {
  const date = amzDate(o.now ?? new Date());
  const day = date.slice(0, 8);
  const payloadHash = req.payloadHash ?? EMPTY_SHA256;
  const added: Record<string, string> = { "x-amz-date": date };
  if (creds.sessionToken) added["x-amz-security-token"] = creds.sessionToken;
  if (o.contentSha256Header) added["x-amz-content-sha256"] = payloadHash;

  const values = new Map<string, string[]>();
  const put = (name: string, value: string) => {
    const k = name.toLowerCase();
    values.set(k, [...(values.get(k) ?? []), value.trim().replace(/\s+/g, " ")]);
  };
  put("host", req.host);
  for (const [k, v] of req.headers ?? []) if (k.toLowerCase() !== "host") put(k, v);
  for (const [k, v] of Object.entries(added)) put(k, v);
  const names = [...values.keys()].sort();
  const signedHeaders = names.join(";");
  const canonicalHeaders = names.map((k) => `${k}:${values.get(k)!.join(",")}\n`).join("");

  const canonicalRequest = [req.method.toUpperCase(), canonicalUri(req.path), canonicalQuery(req.query), canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${day}/${o.region}/${o.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", date, scope, sha256Hex(canonicalRequest)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${creds.secretAccessKey}`, day), o.region), o.service), "aws4_request");
  const signature = createHmac("sha256", key).update(stringToSign, "utf8").digest("hex");
  return {
    headers: { ...added, authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` },
    canonicalRequest,
  };
}

export interface PresignOptions extends SignOptions {
  /** How long the URL works, in seconds (AWS allows up to 7 days; temporary credentials end it sooner). */
  expiresIn: number;
}

/**
 * The query string that makes `req` a presigned request: anyone holding the URL can make exactly
 * that request (same method, host, path, and the signed headers with their values) until it expires.
 */
export function presign(req: SignableRequest, creds: AwsCredentials, o: PresignOptions) {
  const date = amzDate(o.now ?? new Date());
  const day = date.slice(0, 8);
  const scope = `${day}/${o.region}/${o.service}/aws4_request`;
  const values = new Map<string, string[]>();
  const put = (name: string, value: string) => {
    const k = name.toLowerCase();
    values.set(k, [...(values.get(k) ?? []), value.trim().replace(/\s+/g, " ")]);
  };
  put("host", req.host);
  for (const [k, v] of req.headers ?? []) if (k.toLowerCase() !== "host") put(k, v);
  const names = [...values.keys()].sort();
  const signedHeaders = names.join(";");
  const params: [string, string][] = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${creds.accessKeyId}/${scope}`],
    ["X-Amz-Date", date],
    ["X-Amz-Expires", String(o.expiresIn)],
    ...(creds.sessionToken ? ([["X-Amz-Security-Token", creds.sessionToken]] as [string, string][]) : []),
    ["X-Amz-SignedHeaders", signedHeaders],
  ];
  const own = req.query ? `${req.query}&` : "";
  const query = own + params.map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`).join("&");
  const canonicalHeaders = names.map((k) => `${k}:${values.get(k)!.join(",")}\n`).join("");
  const canonicalRequest = [req.method.toUpperCase(), canonicalUri(req.path), canonicalQuery(query), canonicalHeaders, signedHeaders, req.payloadHash ?? EMPTY_SHA256].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", date, scope, sha256Hex(canonicalRequest)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${creds.secretAccessKey}`, day), o.region), o.service), "aws4_request");
  const signature = createHmac("sha256", key).update(stringToSign, "utf8").digest("hex");
  return { query: `${query}&X-Amz-Signature=${signature}`, canonicalRequest };
}

