import { createHmac } from "node:crypto";
import { NotFoundError } from "@kuriko/adapter-core";
import { authedFetch, AzureApiError, type AuthedFetch } from "./http.ts";
import type { TokenSource } from "./token.ts";

/** The Entra resource whose tokens Blob Storage accepts. */
export const STORAGE_RESOURCE = "https://storage.azure.com";
/** Blob Storage's REST version, also the SAS version (its string-to-sign is the 2020-12-06 one). */
export const STORAGE_VERSION = "2022-11-02";

const ACCOUNT = /^[a-z0-9]{3,24}$/;
const CONTAINER = /^[a-z0-9](?!.*--)[a-z0-9-]{1,61}[a-z0-9]$/;
/** The blob names Kuriko makes: sources/<tool>/<hex>.tgz and kept/<tool>/<hex>.tgz. Nothing else is signed or touched. */
const NAME = /^(sources|kept)\/[a-z][a-z0-9-]*\/[0-9a-f]{16}\.tgz$/;
/** Ask for a key that lasts a day; renew it with two hours left, so a link never outlives its key. */
const KEY_LIFETIME_MS = 24 * 3_600_000;
const KEY_RENEW_MS = 2 * 3_600_000;
/** Links start a little in the past, for clocks that run behind. */
const SKEW_MS = 5 * 60_000;

interface DelegationKey {
  oid: string;
  tid: string;
  start: string;
  expiry: string;
  service: string;
  version: string;
  value: Buffer;
  expiresAt: number;
}

const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
const xml = (body: string, tag: string) => {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(body);
  return m ? m[1]!.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&") : undefined;
};

async function failure(res: Response, what: string): Promise<never> {
  const body = await res.text().catch(() => "");
  const code = xml(body, "Code") ?? "";
  const detail = `${what}: ${res.status} ${code} ${xml(body, "Message")?.split("\n")[0] ?? ""}`.trim();
  if (res.status === 404) throw new NotFoundError(detail);
  throw new AzureApiError(res.status, code, detail);
}

/**
 * One Blob Storage container, as Kuriko: only at https://<account>.blob.core.windows.net, and only
 * blobs named as Kuriko names them. Upload and download links are user-delegation SAS, signed with a
 * key Entra gives Kuriko's identity: no storage account key exists, so Terraform can turn them off.
 */
export class BlobContainer {
  readonly account: string;
  readonly container: string;
  readonly #call: AuthedFetch;
  readonly #token: TokenSource;
  readonly #now: () => number;
  #key: Promise<DelegationKey> | null = null;

  constructor(o: { account: string; container: string; token: TokenSource; fetch?: typeof fetch; now?: () => number }) {
    if (!ACCOUNT.test(o.account)) throw new Error(`Not a storage account name: "${o.account}"`);
    if (!CONTAINER.test(o.container)) throw new Error(`Not a blob container name: "${o.container}"`);
    this.account = o.account;
    this.container = o.container;
    this.#token = o.token;
    this.#now = o.now ?? Date.now;
    const origin = `https://${o.account}.blob.core.windows.net`;
    this.#call = authedFetch({
      token: o.token,
      resource: STORAGE_RESOURCE,
      allowed: (u) => u.origin === origin,
      refusal: (u) => `Kuriko only calls its own storage account, not ${u.origin}.`,
      ...(o.fetch ? { fetch: o.fetch } : {}),
    });
  }

  get #origin() {
    return `https://${this.account}.blob.core.windows.net`;
  }

  url(name: string) {
    if (!NAME.test(name)) throw new NotFoundError(`Not a blob Kuriko made: ${name}`);
    return `${this.#origin}/${this.container}/${name}`;
  }

  #headers(extra: Record<string, string> = {}) {
    return { "x-ms-version": STORAGE_VERSION, "x-ms-date": new Date(this.#now()).toUTCString(), ...extra };
  }

  /** Size in bytes, or null if there's no such blob. */
  async size(name: string): Promise<number | null> {
    const res = await this.#call(this.url(name), { method: "HEAD", headers: this.#headers() });
    if (res.status === 404) return null;
    if (!res.ok) return failure(res, `HEAD ${name}`);
    return Number(res.headers.get("content-length"));
  }

  async get(name: string): Promise<Buffer | null> {
    const res = await this.#call(this.url(name), { headers: this.#headers() });
    if (res.status === 404) return null;
    if (!res.ok) return failure(res, `GET ${name}`);
    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * Copies `from` to `to` inside the account, only if `to` doesn't exist yet (If-None-Match: *).
   * True if it copied, false if `to` was already there. NotFoundError if `from` isn't.
   */
  async copyNew(from: string, to: string): Promise<boolean> {
    const res = await this.#call(this.url(to), {
      method: "PUT",
      headers: this.#headers({
        "x-ms-blob-type": "BlockBlob",
        "x-ms-copy-source": this.url(from),
        "x-ms-copy-source-authorization": `Bearer ${await this.#token(STORAGE_RESOURCE)}`,
        "if-none-match": "*",
      }),
      body: "",
    });
    if (res.status === 201) return true;
    if (res.status === 412 || res.status === 409) return false;
    return failure(res, `copy ${from} to ${to}`);
  }

  async delete(name: string) {
    const res = await this.#call(this.url(name), { method: "DELETE", headers: this.#headers({ "x-ms-delete-snapshots": "include" }) });
    if (res.status === 404 || res.ok) return;
    return failure(res, `DELETE ${name}`);
  }

  /** Every blob name under `prefix` (which must end with /, so a tool's folder isn't mistaken for another's). */
  async list(prefix: string): Promise<string[]> {
    if (!/^(sources|kept)\/[a-z][a-z0-9-]*\/$/.test(prefix)) throw new Error(`Not a folder Kuriko made: ${prefix}`);
    const names: string[] = [];
    let marker = "";
    do {
      const u = new URL(`${this.#origin}/${this.container}`);
      u.search = new URLSearchParams({ restype: "container", comp: "list", prefix, ...(marker ? { marker } : {}) }).toString();
      const res = await this.#call(u, { headers: this.#headers() });
      if (!res.ok) return failure(res, `list ${prefix}`);
      const body = await res.text();
      for (const m of body.matchAll(/<Blob>[\s\S]*?<Name>([^<]*)<\/Name>/g)) names.push(xml(`<Name>${m[1]}</Name>`, "Name")!);
      marker = xml(body, "NextMarker") ?? "";
    } while (marker);
    return names;
  }

  /**
   * A link that can do exactly `permissions` to blob `name` over HTTPS until `ttlMs` from now (never
   * past the delegation key's own end). "c": create it, once, never overwrite. "r": read it.
   */
  async link(name: string, permissions: "c" | "r", ttlMs: number): Promise<{ url: string; expiresAt: Date }> {
    const url = this.url(name);
    const key = await this.#delegationKey();
    const start = new Date(this.#now() - SKEW_MS);
    const expiresAt = new Date(Math.min(this.#now() + ttlMs, key.expiresAt));
    const fields = {
      sp: permissions,
      st: iso(start),
      se: iso(expiresAt),
      canonical: `/blob/${this.account}/${this.container}/${name}`,
      skoid: key.oid,
      sktid: key.tid,
      skt: key.start,
      ske: key.expiry,
      sks: key.service,
      skv: key.version,
      spr: "https",
      sv: STORAGE_VERSION,
      sr: "b",
    };
    // The string-to-sign for version 2020-12-06 and later, in Microsoft's order; empty lines are
    // fields Kuriko doesn't use (authorized user, correlation id, IP, snapshot, encryption scope, response headers).
    const toSign = [
      fields.sp, fields.st, fields.se, fields.canonical, fields.skoid, fields.sktid, fields.skt, fields.ske, fields.sks, fields.skv,
      "", "", "", "", fields.spr, fields.sv, fields.sr, "", "", "", "", "", "", "",
    ].join("\n");
    const sig = createHmac("sha256", key.value).update(toSign, "utf8").digest("base64");
    const { canonical: _, ...query } = fields;
    return { url: `${url}?${new URLSearchParams({ ...query, sig }).toString()}`, expiresAt };
  }

  /** Entra's key for signing links, as Kuriko's identity; kept until it's close to running out. */
  async #delegationKey(): Promise<DelegationKey> {
    const k = await (this.#key ?? this.#renewKey()).catch(() => null);
    return k && k.expiresAt - KEY_RENEW_MS > this.#now() ? k : this.#renewKey();
  }

  /** Two callers renewing at once ask for two keys; either signs. */
  #renewKey(): Promise<DelegationKey> {
    const now = this.#now();
    const p = (async () => {
      const body = `<?xml version="1.0" encoding="utf-8"?><KeyInfo><Start>${iso(new Date(now - SKEW_MS))}</Start><Expiry>${iso(new Date(now + KEY_LIFETIME_MS))}</Expiry></KeyInfo>`;
      const res = await this.#call(`${this.#origin}/?restype=service&comp=userdelegationkey`, { method: "POST", headers: this.#headers({ "content-type": "application/xml" }), body });
      if (!res.ok) return failure(res, "getting a user delegation key");
      const text = await res.text();
      const get = (tag: string) => {
        const v = xml(text, tag);
        if (!v) throw new Error(`Azure's user delegation key has no ${tag}`);
        return v;
      };
      const expiry = get("SignedExpiry");
      return { oid: get("SignedOid"), tid: get("SignedTid"), start: get("SignedStart"), expiry, service: get("SignedService"), version: get("SignedVersion"), value: Buffer.from(get("Value"), "base64"), expiresAt: Date.parse(expiry) };
    })();
    this.#key = p;
    p.catch(() => this.#key === p && (this.#key = null));
    return p;
  }
}
